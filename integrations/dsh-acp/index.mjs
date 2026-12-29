import { isAbsolute } from 'node:path';
import { createAcpClient } from './client.mjs';
import { canonical, createSessionStore, digest } from './sessions.mjs';
import { createPublicCollector } from './projection.mjs';
import { WINDOWS_GRANT_WARNING } from '../collab-core/observation-details.mjs';
import { fault, safeFailure } from './errors.mjs';
import { authorizeWorkspace, canonicalDirectory, validateWorkspacePolicy } from './workspace-policy.mjs';

const uncertain = error => error?.uncertain === true || error?.code === 'DSH_ACP_CONTROL_MISMATCH' || typeof error?.code !== 'string' || /TIMEOUT|DISCONNECT|UNKNOWN|CONNECTION|PROTOCOL|FRAME_LIMIT|CLOSED|^ECONN|^EPIPE/.test(error.code);
// The private native control's fixed preset contract; labels alone do not prove policy.
const PERMISSION_POLICIES = Object.freeze({ 'read-only': ['read-only', 'ask'], 'workspace-write': ['workspace-write', 'ask'], 'danger-full-access': ['danger-full-access', 'never'] });

const IDENTITY = ['cwd', 'session', 'namespace'];
const admissionDenied = error => ['PROJECT_ACCESS_DENIED', 'PROJECT_ACCESS_UNSUPPORTED', 'CONFIGURATION_MISMATCH'].includes(error?.code);
const healthCodes = Object.freeze({ 'permission-blocked': 'WINDOWS_WORKSPACE_GRANT_DENIED', 'runtime-error': 'WORKSPACE_PROBE_FAILED', unknown: 'WORKSPACE_PROBE_UNKNOWN' });
function publicHealth(value) {
  const valid = typeof value?.status === 'string' && (value.status === 'healthy' || Object.hasOwn(healthCodes, value.status));
  const status = valid && (value.code === undefined || value.code === healthCodes[value.status]) ? value.status : 'unknown';
  return { status, ...(status !== 'healthy' && { code: healthCodes[status] }),
    ...(typeof value?.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) && { checkedAt: new Date(value.checkedAt).toISOString() }),
    ...(typeof value?.cached === 'boolean' && { cached: value.cached }) };
}
const exact = (input, keys) => { if (!input || typeof input !== 'object' || Object.keys(input).some(k => !keys.includes(k))) throw fault('DSH_ACP_INVALID_INPUT', 'Unsupported operation input; deployment configuration is not a prompt parameter.'); };
const selectionKey = x => JSON.stringify([x.model, x.reasoningEffort ?? null]);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const choices = option => (option?.options ?? []).flatMap(x => Array.isArray(x.options) ? x.options : [x]).map(x => x.value);
function optionsState(value) {
  const options = value?.configOptions;
  if (!Array.isArray(options) || options.length > 32 || options.some(x => !x || typeof x.id !== 'string' || x.type !== 'select' || typeof x.currentValue !== 'string' || !Array.isArray(x.options) || x.options.some(y => !y || (Array.isArray(y.options) ? y.options.some(z => !z || typeof z.value !== 'string') : typeof y.value !== 'string'))) || !options.some(x => x.id === 'model' && x.type === 'select')) throw fault('DSH_ACP_CONFIG_INVALID', 'Complete model configuration state required.');
  if (new Set(options.map(x => x.id)).size !== options.length) throw fault('DSH_ACP_CONFIG_INVALID', 'Ambiguous native configuration option IDs.');
  return structuredClone(options);
}
function current(options) {
  return { model: options.find(x => x.id === 'model')?.currentValue, ...(options.find(x => x.id === 'reasoning_effort') ? { reasoningEffort: options.find(x => x.id === 'reasoning_effort').currentValue } : {}) };
}
function validatePolicy(value) {
  if (!value) throw fault('DSH_ACP_CONFIG_REQUIRED', 'An operator-owned DSH ACP deployment policy is required; no profile was started.');
  const c = structuredClone(value);
  if (c.promptTimeoutMs !== undefined && (!Number.isSafeInteger(c.promptTimeoutMs) || c.promptTimeoutMs < 0 || c.promptTimeoutMs > 2147483647)) throw fault('DSH_ACP_CONFIG_INVALID', 'Invalid operator execution deadline.');
  if (![1, 2].includes(c.schemaVersion) || c.approved !== true || typeof c.profileScope !== 'string' || !c.profileScope || typeof c.policyRevision !== 'string' || !c.policyRevision || !Array.isArray(c.allowedSelections) || !c.allowedSelections.length || c.permissionPolicy !== 'reject-all' || !Array.isArray(c.mcpServers)) throw fault('DSH_ACP_CONFIG_INVALID', 'Incomplete trusted deployment policy.');
  if (c.schemaVersion === 1) {
    if (!Array.isArray(c.allowedWorkspaces) || !c.allowedWorkspaces.length || c.allowedWorkspaces.some(x => typeof x !== 'string' || !isAbsolute(x)) || c.permissionModes !== undefined || c.defaultPermissionMode !== undefined || c.workspacePolicy !== undefined) throw fault('DSH_ACP_CONFIG_INVALID', 'Version 1 requires exact workspace and fixed permission policy.');
  } else {
    validateWorkspacePolicy(c);
    if (!Array.isArray(c.permissionModes) || !c.permissionModes.length || c.permissionModes.some(x => typeof x !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(x)) || new Set(c.permissionModes).size !== c.permissionModes.length || !c.permissionModes.includes(c.defaultPermissionMode)) throw fault('DSH_ACP_CONFIG_INVALID', 'Explicit permission modes and a member default are required.');
    if (!c.launch || typeof c.launch !== 'object' || Array.isArray(c.launch)) throw fault('DSH_ACP_CONFIG_INVALID', 'Trusted loader launch configuration is required.');
  }
  for (const s of c.allowedSelections) {
    exact(s, ['model', 'reasoningEffort']);
    if (typeof s.model !== 'string' || !s.model.trim() || (s.reasoningEffort !== undefined && (typeof s.reasoningEffort !== 'string' || !s.reasoningEffort.trim()))) throw fault('DSH_ACP_CONFIG_INVALID', 'Explicit nonempty model selections required.');
  }
  if (!c.defaultSelection || !c.allowedSelections.some(s => selectionKey(s) === selectionKey(c.defaultSelection))) throw fault('DSH_ACP_CONFIG_INVALID', 'Default must be a separate member of the allowed snapshot.');
  if (c.schemaVersion === 1 && (!isAbsolute(c.launch?.env?.DSH_HOME ?? '') || !isAbsolute(c.launch?.env?.DSH_AGENTS_HOME ?? ''))) throw fault('DSH_ACP_CONFIG_INVALID', 'Independent explicit DSH_HOME and DSH_AGENTS_HOME are required.');
  const routes = c.launch.providerRouteHashes;
  if (routes !== undefined && (!Array.isArray(routes) || !routes.every(isDigest))) throw fault('DSH_ACP_CONFIG_INVALID', 'Invalid provider route fingerprints.');
  // MCP declarations are exclusively constructor-owned. Native validates their full schema.
  if (c.mcpServers.length > 32) throw fault('DSH_ACP_CONFIG_INVALID', 'MCP allowlist too large.');
  return c;
}

// Do not bind the whole resolved config: it contains ambient paths, version
// diagnostics and provider credentials. Only the installed loader's verified
// provider patch is replaceable; other argv (including control patches) are not.
function securityHash(config) {
  const { launch, runtime } = config;
  const args = [...(launch.args ?? [])];
  if (runtime?.mode === 'installed' && runtime.providerPatch && args[3] === '--patch' &&
      (runtime.providerPatch === 'desktop' || args[4] === runtime.providerPatch.path)) args.splice(3, 2);
  const workspace = config.workspacePolicy ?? { mode: 'exact', paths: config.allowedWorkspaces };
  const env = launch.env ?? {};
  return digest({
    schemaVersion: config.schemaVersion, profileScope: config.profileScope,
    workspace: { mode: workspace.mode, paths: workspace.paths?.toSorted() },
    permissionPolicy: config.permissionPolicy, permissionModes: config.permissionModes?.toSorted(),
    defaultPermissionMode: config.defaultPermissionMode, mcpServers: config.mcpServers, promptTimeoutMs: config.promptTimeoutMs ?? 0,
    runtime: runtime?.mode, executable: launch.executable, args, cwd: launch.cwd,
    controlModes: launch.control?.permissionModes?.toSorted(),
    toolGuard: launch.control?.toolGuard,
    home: env.DSH_HOME, agentsHome: env.DSH_AGENTS_HOME, permissionMode: env.DSH_PERMISSION_MODE,
  });
}

/** No model call until execute; no global profile/settings mutations. */
export function createDshAcpService({ root, trustedConfig, clientFactory = createAcpClient, checkProjectMode, initialPermissionMode, preparePrompt, workspaceHealth } = {}) {
  const config = validatePolicy(trustedConfig), store = createSessionStore(root), v2 = config.schemaVersion === 2;
  // An admission default is not a change to the native launch contract. Never
  // apply it to an existing session or use it to silently downgrade a request.
  if (initialPermissionMode !== undefined && (!v2 || !config.permissionModes.includes(initialPermissionMode))) throw fault('DSH_ACP_CONFIG_INVALID', 'Initial mode must be an approved native permission mode.');
  if (checkProjectMode !== undefined && typeof checkProjectMode !== 'function') throw fault('DSH_ACP_CONFIG_INVALID', 'Invalid project permission check.');
  if (workspaceHealth !== undefined && (!v2 || !checkProjectMode || typeof workspaceHealth?.check !== 'function' || typeof workspaceHealth.invalidate !== 'function')) throw fault('DSH_ACP_CONFIG_INVALID', 'Workspace verification requires native v2 and project authorization.');
  const defaultPermissionMode = initialPermissionMode ?? config.defaultPermissionMode;
  const contractHash = securityHash(config), providerRoutes = config.launch.providerRouteHashes ?? [];
  const active = new Map(), busy = new Set(), sessions = new Map(), operations = new Set();
  const shutdown = new AbortController();
  let clientPromise, disposed = false;
  function client() {
    if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.');
    return clientPromise ??= Promise.resolve().then(async () => {
      if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.');
      let c;
      try { c = await clientFactory(config.launch); }
      catch (error) {
        // Only an explicit new request may retry a rejected launch. Never
        // replace a process whose initialization or cleanup is unconfirmed.
        if (error?.beforeLaunch) clientPromise = undefined;
        throw error;
      }
      try { await c.initialize(); return c; }
      catch (error) { await c.dispose(); throw error; }
    });
  }
  async function identity(input) {
    if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.');
    if (!/^[a-zA-Z0-9][\w-]{0,63}$/.test(input.session ?? '') || !/^[a-zA-Z0-9][\w-]{0,63}$/.test(input.namespace ?? 'agy')) throw fault('DSH_ACP_INVALID_INPUT', 'Invalid persistent session label or namespace.');
    const cwd = v2 ? await authorizeWorkspace(config, input.cwd) : await canonical(input.cwd);
    if (!v2) {
      const allowed = await Promise.all(config.allowedWorkspaces.map(canonical));
      if (!allowed.includes(cwd)) throw fault('DSH_ACP_POLICY_DENIED', 'Workspace is not in the approved policy.');
    }
    const fields = { backend: 'dsh', transport: 'acp', profileScope: config.profileScope, cwd, namespace: input.namespace ?? 'agy', session: input.session };
    return { ...fields, key: digest(fields) };
  }
  function checkPolicy(id, record) {
    if (!record) return;
    // Legacy records have only a whole-config policyHash, which cannot prove
    // anything about individual fields after a credential or catalog change.
    // Require the same schema, identity and revision; pin on the next write.
    const legacy = !config.launch.control?.toolGuard && isDigest(record.policyHash) && !Object.hasOwn(record, 'securityHash') && !Object.hasOwn(record, 'providerRoutes');
    if (record.schemaVersion !== config.schemaVersion || record.policyRevision !== config.policyRevision ||
        !record.identity || digest(record.identity) !== digest(id) ||
        (config.runtime?.providerPatch === 'desktop' && !record.providerRoutes?.length) ||
        (!legacy && (record.securityHash !== contractHash || !Array.isArray(record.providerRoutes) ||
          record.providerRoutes.some(hash => !providerRoutes.includes(hash))))) {
      throw fault('DSH_ACP_POLICY_CHANGED', 'Original identity or security policy differs; explicit reconciliation required.');
    }
  }
  const unresolved = record => ['running', 'unknown', 'creating', 'configuring'].includes(record?.state);
  async function lock(input, operation) {
    const id = await identity(input);
    if (unsaved.has(id.key)) throw fault('DSH_ACP_OUTCOME_UNKNOWN', 'Session state requires reconciliation before another operation.');
    if (busy.has(id.key)) throw fault('DSH_ACP_SESSION_BUSY', 'A session operation is already in flight.');
    busy.add(id.key);
    const binding = sessions.get(id.key);
    if (binding) binding.revision++;
    let finish; const done = new Promise(resolve => { finish = resolve; }); operations.add(done);
    try {
      if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.');
      await store.acquire(id.key);
      let record;
      try {
        record = await store.read(id.key);
        checkPolicy(id, record);
        return await operation(id, record);
      } finally {
        // Failed admission and detached duplicate lookups own no native state.
        // A new/resume RPC with no confirmed ID may still have run, however.
        if (!sessions.has(id.key) && !active.has(id.key) && !unsaved.has(id.key) && !unresolved(record) && !unconfirmed.has(id.key)) {
          await store.release(id.key);
        }
      }
    } finally { busy.delete(id.key); operations.delete(done); finish(); }
  }
  // A failed write cannot establish a retryable configuration failure. Fence the
  // in-memory owner too when the disk cannot accept even the unknown marker.
  const unsaved = new Set(), unconfirmed = new Set();
  async function persist(key, record) {
    if (unsaved.has(key)) throw fault('DSH_ACP_CONTROL_UNKNOWN', 'Session state requires reconciliation.');
    record.securityHash = contractHash;
    record.providerRoutes = providerRoutes;
    delete record.policyHash;
    try { await store.save(key, record); }
    catch {
      unsaved.add(key); record.state = 'unknown';
      const error = fault('DSH_ACP_CONTROL_UNKNOWN', 'Native session state could not be persisted; reconciliation is required.');
      record.configError = safeFailure(error);
      try { await store.save(key, record); unsaved.delete(key); }
      catch { await store.fence(key).catch(() => {}); } // Retain ownership even if the filesystem cannot mark it.
      throw error;
    }
  }
  const allowedSelection = selection => !!selection && config.allowedSelections.some(x => selectionKey(x) === selectionKey(selection));
  function requestedSelection(base, settings) {
    const model = settings.model ?? base.model;
    // An effort belongs to its model. Never carry it across a model switch.
    const reasoningEffort = settings.reasoningEffort ?? (model === base.model ? base.reasoningEffort : undefined);
    const selection = { model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    if (!allowedSelection(selection)) throw fault('DSH_ACP_POLICY_DENIED', 'Model/effort selection is outside the approved snapshot.');
    return selection;
  }
  function executionSettings(value) {
    if (value === undefined) return;
    const keys = v2 ? ['permissionMode', 'model', 'reasoningEffort'] : ['model', 'reasoningEffort'];
    exact(value, keys);
    if (Array.isArray(value) || !Object.keys(value).length || Object.values(value).some(x => typeof x !== 'string' || !x.trim() || x.length > 256 || /[\u0000-\u001f\u007f]/.test(x)))
      throw fault('DSH_ACP_INVALID_INPUT', 'Invalid task configuration.');
    if (Object.hasOwn(value, 'permissionMode')) validatePermission(value.permissionMode);
    // Stable order for the native request ledger, including direct adapter calls.
    return Object.fromEntries(keys.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
  }
  const visible = record => ({ backend: 'dsh', transport: 'acp', session: record.identity.session, cwd: record.identity.cwd, namespace: record.identity.namespace, nativeSessionId: record.nativeSessionId, state: record.state, policyRevision: record.policyRevision, selection: record.selection, ...(record.selectionDrift ? { selectionDrift: true } : {}), ...(record.permissionDrift ? { permissionDrift: true } : {}), configRevision: record.configRevision ?? 0, ...(v2 ? { permissionMode: record.permission?.permissionMode ?? null, sandboxMode: record.permission?.sandboxMode ?? null, approvalPolicy: record.permission?.approvalPolicy ?? null, allowedPermissionModes: [...config.permissionModes], defaultPermissionMode } : {}) });
  function validatePermission(mode) {
    if (typeof mode !== 'string' || !config.permissionModes.includes(mode)) throw fault('DSH_ACP_POLICY_DENIED', 'Permission mode is outside the approved snapshot.');
  }
  // Called under the session lock, before even resuming a previously granted
  // native session. An explicit downgrade checks the target, not the old grant.
  async function checkAdmission(id, record, requestedMode) {
    if (v2 && checkProjectMode) await checkProjectMode(id.cwd, requestedMode ?? record?.permission?.permissionMode ?? defaultPermissionMode);
  }
  async function configurationFailure(id, record, error) {
    const unknown = error?.code === 'DSH_ACP_CONTROL_UNKNOWN' || (v2 && uncertain(error));
    // Mismatched control identity is diagnostic evidence, never confirmation
    // that the operation was rejected. Fence both the job and manual control.
    const failure = unknown ? Object.assign(fault(
      error?.code === 'DSH_ACP_CONTROL_MISMATCH' ? error.code : 'DSH_ACP_CONTROL_UNKNOWN',
      'Native configuration outcome is unconfirmed; no retry is permitted.'), { status: 'unknown' }) : error;
    record.state = unknown ? 'unknown' : 'configuration_failed'; record.configError = safeFailure(failure); await persist(id.key, record);
    return failure;
  }
  async function unresolvedNativeFailure(id, record, error) {
    unconfirmed.add(id.key);
    const failure = v2 ? fault('DSH_ACP_CONTROL_UNKNOWN', 'Native session operation outcome is unconfirmed; no retry is permitted.') : error;
    record.state = 'unknown'; record.configError = safeFailure(failure); await persist(id.key, record);
    return failure;
  }
  async function controlRecord(id, record, method, mode) {
    try {
      const c = await client();
      if (typeof c.control !== 'function') throw fault('DSH_ACP_CONTROL_UNAVAILABLE', 'Same-host native permission control is required.');
      const result = await c.control(method, { sessionId: record.nativeSessionId, cwd: id.cwd, ...(method === 'configure' ? { permissionMode: mode } : {}) });
      if (config.launch.control?.toolGuard && result?.toolGuard !== config.launch.control.toolGuard) throw fault('DSH_ACP_CONTROL_DENIED', 'Required scoped tool guard was not confirmed.');
      let actualCwd;
      try { actualCwd = await canonicalDirectory(result?.cwd); } catch { /* An unverifiable response identity is a protocol failure. */ }
      if (!result || result.sessionId !== record.nativeSessionId || actualCwd !== id.cwd || typeof result.permissionMode !== 'string' || typeof result.sandboxMode !== 'string' || typeof result.approvalPolicy !== 'string') throw fault('DSH_ACP_PROTOCOL_ERROR', 'Native permission control returned incomplete or mismatched identity.');
      const actual = { permissionMode: result.permissionMode, sandboxMode: result.sandboxMode, approvalPolicy: result.approvalPolicy };
      const changed = !record.permission || digest(actual) !== digest(record.permission);
      const expectedPolicy = Object.hasOwn(PERMISSION_POLICIES, actual.permissionMode) ? PERMISSION_POLICIES[actual.permissionMode] : undefined;
      const invalid = !expectedPolicy || actual.sandboxMode !== expectedPolicy[0] || actual.approvalPolicy !== expectedPolicy[1];
      // Keep reporting actual metadata, but a passive read cannot authorize it.
      // Persist the blocker together with the observed change, never an idle gap.
      if (invalid || (method === 'configure' ? actual.permissionMode !== mode : record.permission && changed)) {
        record.permissionDrift = true;
        if (workspaceHealth) record.refreshWorkspaceHealth = true;
        record.state = 'configuration_failed';
      }
      if (changed) { record.permission = actual; record.configRevision = (record.configRevision ?? 0) + 1; await persist(id.key, record); }
      if (invalid) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Native permission label does not match its required sandbox and approval policy.');
      return { actual, seq: result.seq };
    } catch (error) { throw await configurationFailure(id, record, error); }
  }
  async function confirmPermission(id, record, expected, method = 'get') {
    const previous = record.permission;
    const { actual, seq } = await controlRecord(id, record, method);
    if (!config.permissionModes.includes(actual.permissionMode) || actual.permissionMode !== expected || (previous?.permissionMode === expected && digest(previous) !== digest(actual))) {
      const error = fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Actual native permissions differ from the confirmed session configuration.');
      await configurationFailure(id, record, error); throw error;
    }
    return seq;
  }
  async function setPermission(id, record, mode) {
    validatePermission(mode);
    if (record.permission?.permissionMode === mode) return confirmPermission(id, record, mode);
    const { actual } = await controlRecord(id, record, 'configure', mode);
    if (actual.permissionMode !== mode) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Native permissions differ from the requested mode.');
    return confirmPermission(id, record, mode);
  }
  // Only a new session or a setter response can change selection. Passive
  // observations must never promote a different (even allowed) model/effort.
  function matchesSelection(options, selected) {
    return allowedSelection(selected) && selectionKey(current(options)) === selectionKey(selected) &&
      options.filter(x => ['model', 'reasoning_effort'].includes(x.id)).every(x => choices(x).includes(x.currentValue));
  }
  function noteDrift(record) {
    record.selectionDrift = true;
    record.state = 'configuration_failed';
    record.configError = safeFailure(fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Native selection differs from the confirmed session selection.'));
  }
  async function saveOptions(id, record, response, observeOnly = false) {
    record.configOptions = optionsState(response);
    if (!observeOnly) record.selection = current(record.configOptions);
    else if (!matchesSelection(record.configOptions, record.selection)) noteDrift(record);
    record.configRevision = (record.configRevision ?? 0) + 1;
    await persist(id.key, record);
  }
  async function applySelectionOption(c, id, record, selected, configId, value) {
    let response;
    try { response = await c.request('session/set_config_option', { sessionId: record.nativeSessionId, configId, value }); }
    catch (error) {
      // Only an explicit invalid-parameter reply is a proven rejection. An
      // arbitrary RPC/transport failure cannot release an uncertain control.
      if (error?.code === 'DSH_ACP_RPC_ERROR' && error.rpcCode === -32602)
        throw fault('DSH_ACP_CONFIG_UNAVAILABLE', 'The native session rejected the requested option.');
      if (error?.code === 'DSH_ACP_RPC_ERROR' || (typeof error?.code === 'string' && uncertain(error)))
        throw fault('DSH_ACP_CONTROL_UNKNOWN', 'Native option acknowledgement is unconfirmed.');
      throw error;
    }
    const actual = current(optionsState(response));
    // The model setter may legitimately reset effort until the next setter.
    // A different model or a wrong final pair is not a confirmed selection.
    if (actual.model !== selected.model || (configId === 'reasoning_effort' && selectionKey(actual) !== selectionKey(selected))) {
      noteDrift(record);
      await saveOptions(id, record, response, true);
      throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'The native response does not confirm the requested selection.');
    }
    // A model setter may reset effort. Until the whole requested pair is
    // verified, persist only the observation, never promote that intermediate
    // pair to the confirmed selection or permit a permission-only recovery.
    if (v2) {
      record.configOptions = optionsState(response);
      record.configRevision = (record.configRevision ?? 0) + 1;
      record.selectionDrift = true;
      await persist(id.key, record);
    } else await saveOptions(id, record, response);
  }
  function cachedOptions(c, record) {
    return optionsState({ configOptions: c.configuration(record.nativeSessionId) });
  }
  async function observeCache(id, record, c) {
    let options;
    try { options = cachedOptions(c, record); }
    catch (error) { noteDrift(record); throw await configurationFailure(id, record, error); }
    if (digest(options) !== digest(record.configOptions)) await saveOptions(id, record, { configOptions: options }, true);
  }
  // Synchronous: no await between reading the latest native cache and writing
  // session/prompt. A control/get RPC can itself deliver config_option_update.
  function verifySelection(c, record, selected) {
    let options;
    try { options = cachedOptions(c, record); }
    catch (error) { noteDrift(record); throw error; }
    if (!matchesSelection(options, selected) || !matchesSelection(record.configOptions, selected)) {
      record.configOptions = options; record.configRevision = (record.configRevision ?? 0) + 1;
      noteDrift(record);
      throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Native model or reasoning effort changed; explicitly configure before sending.');
    }
  }
  async function configureRecord(id, record, selected, permissionMode) {
    if (!allowedSelection(selected)) throw fault('DSH_ACP_POLICY_DENIED', 'Model/effort selection is outside the approved snapshot.');
    if (v2) validatePermission(permissionMode ?? record.permission?.permissionMode);
    const c = await client();
    // A separate configure may precede the write by a restart. Keep only the
    // refresh requirement, never a positive health receipt, in the ledger.
    if (workspaceHealth && (record.permissionDrift || (record.state !== 'creating' && record.permission?.permissionMode === 'read-only' && permissionMode === 'workspace-write'))) record.refreshWorkspaceHealth = true;
    record.state = 'configuring'; await persist(id.key, record);
    try {
      if (!choices(record.configOptions.find(x => x.id === 'model')).includes(selected.model)) throw fault('DSH_ACP_CONFIG_UNAVAILABLE', 'Approved model is not currently advertised.');
      if (current(record.configOptions).model !== selected.model) await applySelectionOption(c, id, record, selected, 'model', selected.model);
      const effort = record.configOptions.find(x => x.id === 'reasoning_effort');
      if (effort) {
        // An explicit native 'off' is distinct from an empty provider default.
        // Like every other effort, it requires both policy and live model support.
        if (!selected.reasoningEffort || !choices(effort).includes(selected.reasoningEffort)) throw fault('DSH_ACP_CONFIG_UNAVAILABLE', 'An explicit approved effort advertised by this model is required.');
        if (effort.currentValue !== selected.reasoningEffort) await applySelectionOption(c, id, record, selected, 'reasoning_effort', selected.reasoningEffort);
      } else if (selected.reasoningEffort !== undefined) throw fault('DSH_ACP_CONFIG_UNAVAILABLE', 'Model does not expose a reasoning effort option.');
      if (!matchesSelection(record.configOptions, selected)) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Returned configuration does not match requested selection.');
      if (v2) {
        verifySelection(c, record, selected);
        // The complete pair is now confirmed independently of permission RPCs.
        record.selection = current(record.configOptions);
        delete record.selectionDrift;
        await setPermission(id, record, permissionMode ?? record.permission?.permissionMode);
      }
      verifySelection(c, record, selected);
      record.selection = current(record.configOptions);
      record.state = 'idle'; delete record.configError; delete record.selectionDrift; delete record.permissionDrift; await persist(id.key, record);
      return record;
    } catch (error) { throw await configurationFailure(id, record, error); }
  }
  async function ensureRecord(id, record, initial = {}) {
    if (record?.state === 'retired') throw fault('DSH_ACP_SESSION_RETIRED', 'Retired labels are not reused.');
    if (unresolved(record)) throw fault('DSH_ACP_OUTCOME_UNKNOWN', 'Unresolved native operation; no resume, retry or replacement session attempted.');
    if (sessions.has(id.key)) {
      if (record?.nativeSessionId !== sessions.get(id.key).nativeSessionId) throw fault('DSH_ACP_SESSION_MISMATCH', 'Recorded native identity differs from the bound session.');
      const c = await client();
      await observeCache(id, record, c);
      if (v2) {
        if (record.state === 'idle') await confirmPermission(id, record, record.permission?.permissionMode);
        else await controlRecord(id, record, 'get');
        await observeCache(id, record, c);
      }
      return record;
    }
    const c = await client();
    if (!record) {
      // Reserve a configured first turn before creating or mutating native state.
      record = { schemaVersion: config.schemaVersion, identity: id, policyRevision: config.policyRevision, state: 'creating', requests: initial.request ? [initial.request] : [] };
      await persist(id.key, record);
      try {
        const result = await c.request('session/new', { cwd: id.cwd, mcpServers: config.mcpServers });
        if (typeof result?.sessionId !== 'string' || !result.sessionId) throw fault('DSH_ACP_PROTOCOL_ERROR', 'Native session identity missing.');
        record.nativeSessionId = result.sessionId;
        if (v2) record.selectionDrift = true; // A native default is not yet an approved pair.
        await saveOptions(id, record, result);
      } catch (error) { throw await unresolvedNativeFailure(id, record, error); }
      sessions.set(id.key, { nativeSessionId: record.nativeSessionId, revision: 0 });
      if (v2) await controlRecord(id, record, 'bind');
      return configureRecord(id, record, initial.selection ?? config.defaultSelection, initial.permissionMode ?? defaultPermissionMode);
    }
    // Resume is exact; native validates canonical workspace. Never list and pick another ID.
    const previousState = record.state, previousPermission = record.permission?.permissionMode;
    // A crash during resume/configuration is unresolved, not permission to retry it.
    if (v2) { record.state = 'configuring'; await persist(id.key, record); }
    let result;
    try { result = await c.request('session/resume', { sessionId: record.nativeSessionId, cwd: id.cwd, mcpServers: config.mcpServers }); }
    catch (error) { throw await unresolvedNativeFailure(id, record, error); }
    try {
      if (!result || (result.sessionId !== undefined && result.sessionId !== record.nativeSessionId)) throw fault('DSH_ACP_SESSION_MISMATCH', 'Resume returned a different native identity.');
      await saveOptions(id, record, result, true);
    } catch (error) { throw await unresolvedNativeFailure(id, record, error); }
    sessions.set(id.key, { nativeSessionId: record.nativeSessionId, revision: 0 });
    if (v2) await confirmPermission(id, record, previousPermission, 'bind');
    await observeCache(id, record, c);
    record.state = record.selectionDrift || ['configuration_failed', 'configuring'].includes(previousState) ? 'configuration_failed' : 'idle';
    await persist(id.key, record); return record;
  }
  async function confirmAdmission(id, record) {
    const seq = await confirmPermission(id, record, record.permission?.permissionMode);
    await checkAdmission(id, record);
    return seq;
  }
  async function checkHealth(id, record, c, signal, refresh) {
    try {
      const health = publicHealth(await workspaceHealth.check({ cwd: id.cwd, nativeSessionId: record.nativeSessionId, signal, refresh,
        run: () => {
          signal.throwIfAborted();
          return c.control('probe', { sessionId: record.nativeSessionId, cwd: id.cwd });
        },
      }));
      delete record.refreshWorkspaceHealth;
      return health;
    } catch (error) {
      // A failed refresh may have stopped before the old receipt was removed.
      record.refreshWorkspaceHealth = true;
      // A lost control acknowledgement outranks concurrent cancellation. Never
      // replace it with a successful get or send another command on that host.
      if (admissionDenied(error)) throw error;
      if (signal.aborted && (error === signal.reason || error?.name === 'AbortError' || error?.code === 'ABORTED')) return;
      return publicHealth({ status: uncertain(error) ? 'unknown' : 'runtime-error' });
    }
  }
  async function resultHealth(id, record, health, warnings, submitted) {
    if (workspaceHealth && submitted && warnings?.includes(WINDOWS_GRANT_WARNING)) {
      health = publicHealth({ status: 'permission-blocked', checkedAt: new Date().toISOString(), cached: false });
      // The prompt already has an outcome. A store failure cannot discard it
      // or permit reuse of the stale positive on this session's next turn.
      try { await workspaceHealth.invalidate({ cwd: id.cwd, nativeSessionId: record.nativeSessionId }); }
      catch { record.refreshWorkspaceHealth = true; }
    }
    return health ? { workspaceHealth: { ...health, promptSubmitted: submitted } } : {};
  }
  const api = {
    async authorize(input) { exact(input, IDENTITY); const id = await identity(input); return { cwd: id.cwd, session: id.session, namespace: id.namespace }; },
    async health(input) {
      exact(input, IDENTITY);
      if (!workspaceHealth) return { status: 'not-applicable' };
      const id = await identity(input);
      const binding = sessions.get(id.key), unchecked = { status: 'unchecked' };
      // Observation must not acquire ownership, resume a client or mutate a
      // ledger. Discard a read overlapping any operation on this session.
      if (!binding || busy.has(id.key) || unsaved.has(id.key)) return unchecked;
      const { nativeSessionId, revision } = binding;
      const provider = await clientPromise;
      const record = await store.read(id.key);
      checkPolicy(id, record);
      if (record?.state !== 'idle' || record.nativeSessionId !== nativeSessionId ||
          record.permission?.permissionMode !== 'workspace-write' || record.refreshWorkspaceHealth) return unchecked;
      const result = await workspaceHealth.read(id.cwd, nativeSessionId);
      return disposed || provider.closed || binding.revision !== revision ? unchecked : result;
    },
    async ensure(input) {
      exact(input, IDENTITY);
      return lock(input, async (id, record) => {
        await checkAdmission(id, record);
        return visible(await ensureRecord(id, record));
      });
    },
    async probe(input, { signal } = {}) {
      exact(input, IDENTITY);
      if (!workspaceHealth) throw fault('PROJECT_ACCESS_UNSUPPORTED', 'Workspace verification is unavailable.');
      const stop = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
      const aborted = () => fault('ABORTED', 'Workspace verification cancelled.');
      if (stop.aborted) throw aborted();
      return lock(input, async (id, record) => {
        if (!record) throw fault('DSH_ACP_SESSION_NOT_FOUND', 'No registered session exists.');
        if (record.state !== 'idle') throw fault(unresolved(record) ? 'DSH_ACP_OUTCOME_UNKNOWN' : 'DSH_ACP_CONFIG_INVALID', 'An idle session is required for verification.');
        if (typeof record.nativeSessionId !== 'string' || !record.nativeSessionId) throw fault('DSH_ACP_SESSION_MISMATCH', 'An exact recorded native session is required.');
        if (record.permission?.permissionMode !== 'workspace-write') throw fault('DSH_ACP_POLICY_DENIED', 'Verification requires an existing write session.');
        validatePermission(record.permission.permissionMode);
        await checkAdmission(id, record);
        if (stop.aborted) throw aborted();
        // A cold manual verification must not resume a project that would
        // start additional MCP processes. Warm sessions are already bound and
        // may be probed without replaying their launch configuration.
        if (!sessions.has(id.key) && config.mcpServers.length) throw fault('PROJECT_ACCESS_UNSUPPORTED', 'Cold workspace verification with MCP servers is unavailable.');
        // Only resume the exact recorded ID. Never create, set options or switch modes.
        await ensureRecord(id, record);
        if (record.state !== 'idle' || record.permissionDrift || record.selectionDrift) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Confirmed session configuration required.');
        const c = await client();
        await checkAdmission(id, record);
        if (stop.aborted) throw aborted();
        record.state = 'configuring'; await persist(id.key, record);
        let health;
        try {
          health = await checkHealth(id, record, c, stop, true);
          if (health?.status === 'unknown') record.state = 'unknown';
          else if (!stop.aborted) {
            await confirmAdmission(id, record);
            verifySelection(c, record, record.selection);
          }
        } finally {
          if (record.state === 'configuring') record.state = 'idle';
          await persist(id.key, record);
        }
        if (stop.aborted && health?.status !== 'unknown') throw aborted();
        return health;
      });
    },
    async status(input) {
      exact(input, IDENTITY); const id = await identity(input);
      if (unsaved.has(id.key)) return { state: 'unknown', backend: 'dsh', transport: 'acp' };
      let record = await store.read(id.key);
      if (!record) return { state: 'absent', backend: 'dsh', transport: 'acp', ...(v2 ? { allowedPermissionModes: [...config.permissionModes], defaultPermissionMode } : {}) };
      if (sessions.has(id.key) && !busy.has(id.key) && ['idle', 'configuration_failed'].includes(record.state)) {
        record = await lock(input, async (currentId, latest) => {
          if (!['idle', 'configuration_failed'].includes(latest.state)) return latest;
          try {
            if (v2) {
              if (latest.state === 'idle') await confirmPermission(currentId, latest, latest.permission?.permissionMode);
              else await controlRecord(currentId, latest, 'get');
            }
            await observeCache(currentId, latest, await client());
          } catch { /* Return the persisted failure and last actual native metadata. */ }
          return latest;
        });
      }
      const result = visible(record); if (record.state === 'running' && !active.has(id.key)) result.state = 'unknown';
      if (record.state === 'configuring' && !busy.has(id.key)) result.state = 'unknown';
      return result;
    },
    async getConfig(input) {
      exact(input, IDENTITY);
      return lock(input, async (id, record) => {
        await checkAdmission(id, record);
        const r = await ensureRecord(id, record);
        return { ...visible(r), allowedSelections: structuredClone(config.allowedSelections), defaultSelection: structuredClone(config.defaultSelection), configOptions: r.configOptions.filter(x => ['model', 'reasoning_effort'].includes(x.id)).map(x => ({ id: x.id, type: 'select', currentValue: x.currentValue, values: choices(x).filter(v => x.id === 'model' ? config.allowedSelections.some(s => s.model === v) : config.allowedSelections.some(s => s.model === r.selection.model && s.reasoningEffort === v)) })) };
      });
    },
    async configure(input) {
      exact(input, [...IDENTITY, 'model', 'reasoningEffort', ...(v2 ? ['permissionMode'] : [])]);
      if (v2 && input.permissionMode !== undefined) validatePermission(input.permissionMode);
      return lock(input, async (id, record) => {
        await checkAdmission(id, record, input.permissionMode);
        if (!record) return visible(await ensureRecord(id, record, { selection: requestedSelection(config.defaultSelection, input), permissionMode: input.permissionMode }));
        const r = await ensureRecord(id, record);
        if (v2 && r.permissionDrift && input.permissionMode === undefined)
          throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Explicit permission correction required before model changes.');
        if (r.selectionDrift && input.model === undefined && input.reasoningEffort === undefined)
          throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Explicit model or effort correction required before permission changes.');
        const selection = requestedSelection(r.selection, input);
        return visible(await configureRecord(id, r, selection, input.permissionMode));
      });
    },
    async execute(input, { signal, onEvent, onSelection } = {}) {
      exact(input, [...IDENTITY, 'backend', 'requestId', 'prompt', 'timeout', 'permissions', 'executionConfig']);
      const settings = executionSettings(input.executionConfig);
      if (input.backend !== 'dsh' || (input.permissions !== undefined && input.permissions !== 'deny-all') || typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 1024 * 1024 || !/^[\w.:-]{1,128}$/.test(input.requestId ?? '') || (input.timeout !== undefined && (!Number.isInteger(input.timeout) || input.timeout < 10 || input.timeout > 1800))) throw fault('DSH_ACP_INVALID_INPUT', 'Valid DSH request, deny-all permissions and bounded timeout required.');
      if (signal?.aborted) return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '', toolEvents: [] };
      return lock(input, async (id, existing) => {
        const requestHash = digest({ prompt: input.prompt, timeout: input.timeout, permissions: input.permissions, executionConfig: settings });
        const request = { id: input.requestId, hash: requestHash };
        // Check persisted requests before ensure can resume or configure native state.
        const prior = existing?.requests.find(x => x.id === input.requestId);
        if (prior) {
          if (prior.hash !== requestHash) throw fault('DSH_ACP_REQUEST_CONFLICT', 'Request identity already used with different content.');
          return { status: 'unknown', answer: '', text: '', limitations: ['Request already registered; no automatic resend. Read the collaboration job history.'] };
        }
        if (existing && existing.state !== 'idle') throw fault(unresolved(existing) ? 'DSH_ACP_OUTCOME_UNKNOWN' : 'DSH_ACP_CONFIG_INVALID', 'Confirmed idle configuration is required before execution changes.');
        await checkAdmission(id, existing, settings?.permissionMode);
        const selection = settings && requestedSelection(existing ? existing.selection : config.defaultSelection, settings);
        // Reserve before the first native read/bind as well as before setters:
        // a failed write admission must not replay after an explicit correction.
        const reserveEarly = workspaceHealth && (settings?.permissionMode ?? existing?.permission?.permissionMode ?? defaultPermissionMode) === 'workspace-write';
        if (existing && reserveEarly) { existing.requests.push(request); await persist(id.key, existing); }
        const record = await ensureRecord(id, existing, { selection, permissionMode: settings?.permissionMode, request: (settings || reserveEarly) ? request : undefined });
        if (v2 && record.selectionDrift) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'The native model or reasoning effort changed; explicit correction is required.');
        if (record.state !== 'idle' || !allowedSelection(record.selection)) throw fault('DSH_ACP_CONFIG_INVALID', 'Confirmed idle configuration is required before prompting.');
        if (existing && settings) {
          // Reserve this request before any mutation, so a failed configuration is never retried implicitly.
          if (!reserveEarly) { record.requests.push(request); await persist(id.key, record); }
          await configureRecord(id, record, selection, settings.permissionMode);
        }
        if (signal?.aborted) return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '' };
        const c = await client(), collector = createPublicCollector(onEvent, id.cwd);
        let submitted = false, health, reportedSelection, beforePrompt;
        const unsubscribe = c.subscribe(record.nativeSessionId, collector.update, collector.permission);
        const cancel = () => { if (submitted) { try { c.cancel(record.nativeSessionId); } catch { /* response/disconnect decides outcome */ } } };
        const ownControl = new AbortController(); ownControl.signal.addEventListener('abort', cancel, { once: true }); signal?.addEventListener('abort', cancel, { once: true });
        const stop = signal ? AbortSignal.any([signal, ownControl.signal]) : ownControl.signal;
        const cancelled = async () => {
          record.state = 'idle'; await persist(id.key, record);
          return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '', toolEvents: [], ...(health && { workspaceHealth: { ...health, promptSubmitted: false } }) };
        };
        try {
          if (!settings && !reserveEarly) record.requests.push(request);
          record.state = 'running'; await persist(id.key, record);
          active.set(id.key, ownControl);
          if (stop.aborted || disposed) return await cancelled();
          if (v2) {
            beforePrompt = await confirmAdmission(id, record);
            if (stop.aborted || disposed) return await cancelled();
            if (workspaceHealth && record.permission.permissionMode === 'workspace-write') {
              verifySelection(c, record, record.selection);
               // A cached probe is observational only. Every native prompt must
               // prove the current session's runner, host and temporary grant;
               // a host switch or provider restart cannot inherit old ACL evidence.
               health = await checkHealth(id, record, c, stop, true);
              if (health?.status !== 'unknown') {
                if (stop.aborted || disposed) return await cancelled();
                // A cached answer is not an authorization. Re-confirm the native
                // identity, guard, project grant and live selection under lock.
                beforePrompt = await confirmAdmission(id, record);
                if (stop.aborted || disposed) return await cancelled();
              }
              if (health.status !== 'healthy') {
                const unknown = health.status === 'unknown';
                record.state = unknown ? 'unknown' : 'idle'; await persist(id.key, record);
                return { status: unknown ? 'unknown' : 'failed', ok: false, error: { code: health.code },
                  text: '', answer: '', toolEvents: [], workspaceHealth: { ...health, promptSubmitted: false } };
              }
            }
          }
          verifySelection(c, record, record.selection);
          // Use the confirmed live mode, including inherited modes. The original
          // request, not an adapter hint, remains the idempotency identity.
          const prompt = preparePrompt ? preparePrompt(input, record.permission?.permissionMode).prompt : input.prompt;
          reportedSelection = { ...record.selection };
          submitted = true;
          const pending = c.request('session/prompt', { sessionId: record.nativeSessionId, prompt: [{ type: 'text', text: prompt }] }, { deadlineMs: config.promptTimeoutMs ?? 0 });
          onSelection?.(reportedSelection);
          const response = await pending.catch(async error => {
            if (error?.code === 'DSH_ACP_RPC_ERROR' && error.rpcCode === -32603 && Number.isSafeInteger(beforePrompt)) {
              const sessionId = record.nativeSessionId;
              const receipt = await c.control('get', { sessionId, cwd: id.cwd }).catch(() => null);
              if (receipt?.sessionId === sessionId && Number.isSafeInteger(receipt.authSeq) &&
                  receipt.authSeq > beforePrompt && receipt.authSeq <= receipt.seq &&
                  await canonicalDirectory(receipt.cwd).catch(() => null) === id.cwd) {
                throw fault('AUTHENTICATION_FAILED', 'Native model authentication failed.');
              }
            }
            throw error;
          });
          const result = await collector.result({ complete: response?.stopReason === 'end_turn' });
          result.reportedSelection = reportedSelection;
          Object.assign(result, await resultHealth(id, record, health, result.warnings, submitted));
          record.state = 'idle'; await persist(id.key, record);
          if (response?.stopReason === 'cancelled') return { ...result, status: 'cancelled', cancellationConfirmed: signal?.aborted === true || ownControl.signal.aborted, stopReason: 'cancelled' };
          if (response?.stopReason !== 'end_turn') return { ...result, status: 'failed', ok: false, stopReason: response?.stopReason, error: safeFailure(fault('DSH_ACP_TURN_INCOMPLETE', 'Native prompt did not reach end_turn.')) };
          return { ...result, status: 'completed', stopReason: 'end_turn' };
        } catch (error) {
          // Revocation after configuration but before sending is a definite
          // local refusal, not an ambiguous native operation. Retain the ID.
          if (!submitted && record.state === 'running' && admissionDenied(error)) {
            record.state = 'idle'; await persist(id.key, record);
            if (health) error.details = { workspaceHealth: { ...health, promptSubmitted: false } };
            throw error;
          }
          const rejectedBeforeSubmit = !submitted && record.state === 'configuration_failed' && !uncertain(error);
          if (!rejectedBeforeSubmit) record.state = 'unknown';
          const { warnings } = await collector.result({ complete: false });
          const evidence = await resultHealth(id, record, health, warnings, submitted);
          await persist(id.key, record);
          // A confirmed pre-dispatch mismatch must not poison the collaboration
          // channel with an unknown result: allow explicit same-ID correction.
          if (rejectedBeforeSubmit) {
            if (health) error.details = evidence;
            throw error;
          }
          return { status: 'unknown', error: safeFailure(error, 'DSH_ACP_OUTCOME_UNKNOWN'), text: '', answer: '', toolEvents: [], ...evidence, ...(reportedSelection && { reportedSelection }), ...(warnings && { warnings }), limitations: ['Native prompt outcome is unconfirmed. Session is blocked; no retry, fallback or replacement was attempted.'] };
        } finally { active.delete(id.key); unsubscribe(); signal?.removeEventListener('abort', cancel); }
      });
    },
    async cancel(input) { exact(input, IDENTITY); const id = await identity(input); const control = active.get(id.key); if (!control) throw fault('DSH_ACP_NOT_ACTIVE', 'No prompt owned by this service is active.'); control.abort(); return { cancellationRequested: true }; },
    async close(input) {
      exact(input, IDENTITY);
      return lock(input, async (id, record) => {
        if (!record) throw fault('DSH_ACP_SESSION_NOT_FOUND', 'No registered session exists.');
        if (unresolved(record)) throw fault('DSH_ACP_OUTCOME_UNKNOWN', 'Unresolved session must be reconciled before retirement.');
        if (sessions.has(id.key)) {
          const c = await client();
          try { await c.request('session/close', { sessionId: record.nativeSessionId }); }
          catch (error) { throw await unresolvedNativeFailure(id, record, error); }
        }
        record.state = 'retired'; await persist(id.key, record); sessions.delete(id.key);
        return visible(record);
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      shutdown.abort();
      for (const control of active.values()) control.abort();
      let cleanupError;
      if (clientPromise) { try { await (await clientPromise).dispose(); } catch (error) { if (!error?.beforeLaunch) cleanupError = error; } }
      await Promise.allSettled([...operations]);
      if (cleanupError) {
        await store.fence().catch(() => {});
        throw fault('DSH_ACP_CLEANUP_UNKNOWN', 'Process exit unconfirmed; ownership locks retained.');
      }
      await store.dispose(unsaved);
      if (unsaved.size) throw fault('DSH_ACP_CLEANUP_UNKNOWN', 'Unconfirmed session state; affected ownership locks retained.');
    },
  };
  return api;
}
