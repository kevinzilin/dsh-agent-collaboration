import { isAbsolute } from 'node:path';
import { createAcpClient } from './client.mjs';
import { canonical, createSessionStore, digest } from './sessions.mjs';
import { createPublicCollector } from './projection.mjs';
import { fault, safeFailure } from './errors.mjs';
import { authorizeWorkspace, canonicalDirectory, validateWorkspacePolicy } from './workspace-policy.mjs';

const uncertain = error => error?.uncertain === true || typeof error?.code !== 'string' || /TIMEOUT|DISCONNECT|UNKNOWN|CONNECTION|PROTOCOL|FRAME_LIMIT|CLOSED|^ECONN|^EPIPE/.test(error.code);
// The private native control's fixed preset contract; labels alone do not prove policy.
const PERMISSION_POLICIES = Object.freeze({ 'read-only': ['read-only', 'ask'], 'workspace-write': ['workspace-write', 'ask'], 'danger-full-access': ['danger-full-access', 'never'] });

const IDENTITY = ['cwd', 'session', 'namespace'];
const exact = (input, keys) => { if (!input || typeof input !== 'object' || Object.keys(input).some(k => !keys.includes(k))) throw fault('DSH_ACP_INVALID_INPUT', 'Unsupported operation input; deployment configuration is not a prompt parameter.'); };
const selectionKey = x => JSON.stringify([x.model, x.reasoningEffort ?? null]);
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
    if (typeof s.model !== 'string' || !s.model || (s.reasoningEffort !== undefined && (typeof s.reasoningEffort !== 'string' || !s.reasoningEffort || s.reasoningEffort.toLowerCase() === 'off'))) throw fault('DSH_ACP_CONFIG_INVALID', 'Explicit non-off model selections required.');
  }
  if (!c.defaultSelection || !c.allowedSelections.some(s => selectionKey(s) === selectionKey(c.defaultSelection))) throw fault('DSH_ACP_CONFIG_INVALID', 'Default must be a separate member of the allowed snapshot.');
  if (c.schemaVersion === 1 && (!isAbsolute(c.launch?.env?.DSH_HOME ?? '') || !isAbsolute(c.launch?.env?.DSH_AGENTS_HOME ?? ''))) throw fault('DSH_ACP_CONFIG_INVALID', 'Independent explicit DSH_HOME and DSH_AGENTS_HOME are required.');
  // MCP declarations are exclusively constructor-owned. Native validates their full schema.
  if (c.mcpServers.length > 32) throw fault('DSH_ACP_CONFIG_INVALID', 'MCP allowlist too large.');
  return c;
}

/** No model call until execute; no global profile/settings mutations. */
export function createDshAcpService({ root, trustedConfig, clientFactory = createAcpClient } = {}) {
  const config = validatePolicy(trustedConfig), store = createSessionStore(root), v2 = config.schemaVersion === 2;
  const policyHash = digest(config), active = new Map(), busy = new Set(), sessions = new Map(), operations = new Set();
  let clientPromise, disposed = false;
  const client = () => { if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.'); return clientPromise ??= Promise.resolve().then(async () => { if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.'); const c = await clientFactory(config.launch); try { await c.initialize(); return c; } catch (error) { await c.dispose(); throw error; } }); };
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
  async function lock(input, operation) {
    const id = await identity(input);
    if (unsaved.has(id.key)) throw fault('DSH_ACP_OUTCOME_UNKNOWN', 'Session state requires reconciliation before another operation.');
    if (busy.has(id.key)) throw fault('DSH_ACP_SESSION_BUSY', 'A session operation is already in flight.');
    busy.add(id.key);
    let finish; const done = new Promise(resolve => { finish = resolve; }); operations.add(done);
    try { if (disposed) throw fault('DSH_ACP_CLOSED', 'Service is closed.'); await store.acquire(id.key); return await operation(id); } finally { busy.delete(id.key); operations.delete(done); finish(); }
  }
  // A failed write cannot establish a retryable configuration failure. Fence the
  // in-memory owner too when the disk cannot accept even the unknown marker.
  const unsaved = new Set();
  async function persist(key, record) {
    try { await store.save(key, record); }
    catch {
      unsaved.add(key); record.state = 'unknown';
      const error = fault('DSH_ACP_CONTROL_UNKNOWN', 'Native session state could not be persisted; reconciliation is required.');
      record.configError = safeFailure(error);
      try { await store.save(key, record); unsaved.delete(key); } catch { /* Retain the ownership lock on disposal. */ }
      throw error;
    }
  }
  const allowedSelection = selection => !!selection && config.allowedSelections.some(x => selectionKey(x) === selectionKey(selection));
  const visible = record => ({ backend: 'dsh', transport: 'acp', session: record.identity.session, cwd: record.identity.cwd, namespace: record.identity.namespace, nativeSessionId: record.nativeSessionId, state: record.state, policyRevision: record.policyRevision, selection: record.selection, ...(record.selectionDrift ? { selectionDrift: true } : {}), ...(record.permissionDrift ? { permissionDrift: true } : {}), configRevision: record.configRevision ?? 0, ...(v2 ? { permissionMode: record.permission?.permissionMode ?? null, sandboxMode: record.permission?.sandboxMode ?? null, approvalPolicy: record.permission?.approvalPolicy ?? null, allowedPermissionModes: [...config.permissionModes], defaultPermissionMode: config.defaultPermissionMode } : {}) });
  function validatePermission(mode) {
    if (typeof mode !== 'string' || !config.permissionModes.includes(mode)) throw fault('DSH_ACP_POLICY_DENIED', 'Permission mode is outside the approved snapshot.');
  }
  async function configurationFailure(id, record, error) {
    const unknown = error?.code === 'DSH_ACP_CONTROL_UNKNOWN' || (v2 && uncertain(error));
    const failure = unknown ? fault('DSH_ACP_CONTROL_UNKNOWN', 'Native configuration outcome is unconfirmed; no retry is permitted.') : error;
    record.state = unknown ? 'unknown' : 'configuration_failed'; record.configError = safeFailure(failure); await persist(id.key, record);
    return failure;
  }
  async function unresolvedNativeFailure(id, record, error) {
    const failure = v2 ? fault('DSH_ACP_CONTROL_UNKNOWN', 'Native session operation outcome is unconfirmed; no retry is permitted.') : error;
    record.state = 'unknown'; record.configError = safeFailure(failure); await persist(id.key, record);
    return failure;
  }
  async function controlRecord(id, record, method, mode) {
    try {
      const c = await client();
      if (typeof c.control !== 'function') throw fault('DSH_ACP_CONTROL_UNAVAILABLE', 'Same-host native permission control is required.');
      const result = await c.control(method, { sessionId: record.nativeSessionId, cwd: id.cwd, ...(method === 'configure' ? { permissionMode: mode } : {}) });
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
        record.state = 'configuration_failed';
      }
      if (changed) { record.permission = actual; record.configRevision = (record.configRevision ?? 0) + 1; await persist(id.key, record); }
      if (invalid) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Native permission label does not match its required sandbox and approval policy.');
      return actual;
    } catch (error) { throw await configurationFailure(id, record, error); }
  }
  async function confirmPermission(id, record, expected, method = 'get') {
    const previous = record.permission;
    const actual = await controlRecord(id, record, method);
    if (!config.permissionModes.includes(actual.permissionMode) || actual.permissionMode !== expected || (previous?.permissionMode === expected && digest(previous) !== digest(actual))) {
      const error = fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Actual native permissions differ from the confirmed session configuration.');
      await configurationFailure(id, record, error); throw error;
    }
    return actual;
  }
  async function setPermission(id, record, mode) {
    validatePermission(mode);
    if (record.permission?.permissionMode === mode) return confirmPermission(id, record, mode);
    const actual = await controlRecord(id, record, 'configure', mode);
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
      if (v2 && error?.code === 'DSH_ACP_RPC_ERROR')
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
    record.state = 'configuring'; await persist(id.key, record);
    try {
      if (!choices(record.configOptions.find(x => x.id === 'model')).includes(selected.model)) throw fault('DSH_ACP_CONFIG_UNAVAILABLE', 'Approved model is not currently advertised.');
      if (current(record.configOptions).model !== selected.model) await applySelectionOption(c, id, record, selected, 'model', selected.model);
      const effort = record.configOptions.find(x => x.id === 'reasoning_effort');
      if (effort) {
        if (!selected.reasoningEffort || selected.reasoningEffort.toLowerCase() === 'off' || !choices(effort).includes(selected.reasoningEffort)) throw fault('DSH_ACP_CONFIG_UNAVAILABLE', 'Explicit approved non-off effort is required by this model.');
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
  async function ensureRecord(id) {
    let record = await store.read(id.key);
    if (record && (record.policyHash !== policyHash || digest(record.identity) !== digest(id))) throw fault('DSH_ACP_POLICY_CHANGED', 'Original identity/policy snapshot differs; explicit reconciliation required.');
    if (record?.state === 'retired') throw fault('DSH_ACP_SESSION_RETIRED', 'Retired labels are not reused.');
    if (record && (['running', 'unknown', 'creating'].includes(record.state) || (v2 && record.state === 'configuring'))) throw fault('DSH_ACP_OUTCOME_UNKNOWN', 'Unresolved native operation; no resume, retry or replacement session attempted.');
    if (sessions.has(id.key)) {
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
      record = { schemaVersion: config.schemaVersion, identity: id, policyHash, policyRevision: config.policyRevision, state: 'creating', requests: [] };
      await persist(id.key, record);
      try {
        const result = await c.request('session/new', { cwd: id.cwd, mcpServers: config.mcpServers });
        if (typeof result?.sessionId !== 'string' || !result.sessionId) throw fault('DSH_ACP_PROTOCOL_ERROR', 'Native session identity missing.');
        record.nativeSessionId = result.sessionId;
        if (v2) record.selectionDrift = true; // A native default is not yet an approved pair.
        await saveOptions(id, record, result);
      } catch (error) { throw await unresolvedNativeFailure(id, record, error); }
      sessions.set(id.key, record.nativeSessionId);
      if (v2) await controlRecord(id, record, 'bind');
      return configureRecord(id, record, config.defaultSelection, v2 ? config.defaultPermissionMode : undefined);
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
    sessions.set(id.key, record.nativeSessionId);
    if (v2) await confirmPermission(id, record, previousPermission, 'bind');
    await observeCache(id, record, c);
    record.state = record.selectionDrift || ['configuration_failed', 'configuring'].includes(previousState) ? 'configuration_failed' : 'idle';
    await persist(id.key, record); return record;
  }
  const api = {
    async authorize(input) { exact(input, IDENTITY); const id = await identity(input); return { cwd: id.cwd, session: id.session, namespace: id.namespace }; },
    async ensure(input) { exact(input, IDENTITY); return lock(input, async id => visible(await ensureRecord(id))); },
    async status(input) {
      exact(input, IDENTITY); const id = await identity(input);
      if (unsaved.has(id.key)) return { state: 'unknown', backend: 'dsh', transport: 'acp' };
      let record = await store.read(id.key);
      if (!record) return { state: 'absent', backend: 'dsh', transport: 'acp', ...(v2 ? { allowedPermissionModes: [...config.permissionModes], defaultPermissionMode: config.defaultPermissionMode } : {}) };
      if (sessions.has(id.key) && !busy.has(id.key) && ['idle', 'configuration_failed'].includes(record.state)) {
        record = await lock(input, async currentId => {
          const latest = await store.read(currentId.key);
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
      if (v2 && record.state === 'configuring' && !busy.has(id.key)) result.state = 'unknown';
      return result;
    },
    async getConfig(input) {
      exact(input, IDENTITY); return lock(input, async id => { const r = await ensureRecord(id); return { ...visible(r), allowedSelections: structuredClone(config.allowedSelections), defaultSelection: structuredClone(config.defaultSelection), configOptions: r.configOptions.filter(x => ['model', 'reasoning_effort'].includes(x.id)).map(x => ({ id: x.id, type: 'select', currentValue: x.currentValue, values: choices(x).filter(v => x.id === 'model' ? config.allowedSelections.some(s => s.model === v) : config.allowedSelections.some(s => s.model === r.selection.model && s.reasoningEffort === v)) })) }; });
    },
    async configure(input) {
      exact(input, [...IDENTITY, 'model', 'reasoningEffort', ...(v2 ? ['permissionMode'] : [])]);
      if (v2 && input.permissionMode !== undefined) validatePermission(input.permissionMode);
      return lock(input, async id => {
        const r = await ensureRecord(id);
        if (v2 && r.permissionDrift && input.permissionMode === undefined)
          throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Explicit permission correction required before model changes.');
        if (r.selectionDrift && input.model === undefined && input.reasoningEffort === undefined)
          throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'Explicit model or effort correction required before permission changes.');
        const selection = { model: input.model ?? r.selection.model, ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : input.model && input.model !== r.selection.model ? {} : r.selection.reasoningEffort !== undefined ? { reasoningEffort: r.selection.reasoningEffort } : {}) };
        return visible(await configureRecord(id, r, selection, input.permissionMode));
      });
    },
    async execute(input, { signal, onEvent } = {}) {
      exact(input, [...IDENTITY, 'backend', 'requestId', 'prompt', 'timeout', 'permissions', ...(v2 ? ['executionConfig'] : [])]);
      if (input.executionConfig !== undefined) { exact(input.executionConfig, ['permissionMode']); validatePermission(input.executionConfig.permissionMode); }
      if (input.backend !== 'dsh' || (input.permissions !== undefined && input.permissions !== 'deny-all') || typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 1024 * 1024 || !/^[\w.:-]{1,128}$/.test(input.requestId ?? '') || (input.timeout !== undefined && (!Number.isInteger(input.timeout) || input.timeout < 10 || input.timeout > 1800))) throw fault('DSH_ACP_INVALID_INPUT', 'Valid DSH request, deny-all permissions and bounded timeout required.');
      if (signal?.aborted) return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '', toolEvents: [] };
      return lock(input, async id => {
        const requestHash = digest({ prompt: input.prompt, timeout: input.timeout, permissions: input.permissions, ...(v2 && input.executionConfig !== undefined ? { executionConfig: input.executionConfig } : {}) });
        const duplicate = record => {
          const prior = record?.requests.find(x => x.id === input.requestId);
          if (!prior) return;
          if (prior.hash !== requestHash) throw fault('DSH_ACP_REQUEST_CONFLICT', 'Request identity already used with different content.');
          return { status: 'unknown', answer: '', text: '', limitations: ['Request already registered; no automatic resend. Read the collaboration job history.'] };
        };
        // Check persisted requests before ensure can resume or configure native state.
        if (v2) {
          const existing = await store.read(id.key);
          if (existing && (existing.policyHash !== policyHash || digest(existing.identity) !== digest(id))) throw fault('DSH_ACP_POLICY_CHANGED', 'Original identity/policy snapshot differs; explicit reconciliation required.');
          const repeated = duplicate(existing); if (repeated) return repeated;
          if (existing && existing.state !== 'idle') throw fault(['running', 'unknown', 'creating', 'configuring'].includes(existing.state) ? 'DSH_ACP_OUTCOME_UNKNOWN' : 'DSH_ACP_CONFIG_INVALID', 'Confirmed idle configuration is required before execution changes.');
        }
        const record = await ensureRecord(id);
        if (v2 && record.selectionDrift) throw fault('DSH_ACP_CONFIGURATION_MISMATCH', 'The native model or reasoning effort changed; explicit correction is required.');
        if (record.state !== 'idle' || !allowedSelection(record.selection)) throw fault('DSH_ACP_CONFIG_INVALID', 'Confirmed idle configuration is required before prompting.');
        const repeated = duplicate(record); if (repeated) return repeated;
        if (v2 && input.executionConfig !== undefined) {
          // Reserve this request before any mutation, so a failed configuration is never retried implicitly.
          record.requests.push({ id: input.requestId, hash: requestHash }); await persist(id.key, record);
          await configureRecord(id, record, record.selection, input.executionConfig.permissionMode);
        }
        if (signal?.aborted) return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '' };
        const c = await client(), collector = createPublicCollector(onEvent);
        let submitted = false;
        const unsubscribe = c.subscribe(record.nativeSessionId, collector.update);
        const cancel = () => { if (submitted) { try { c.cancel(record.nativeSessionId); } catch { /* response/disconnect decides outcome */ } } };
        const ownControl = new AbortController(); ownControl.signal.addEventListener('abort', cancel, { once: true }); signal?.addEventListener('abort', cancel, { once: true });
        try {
          if (!record.requests.some(x => x.id === input.requestId)) record.requests.push({ id: input.requestId, hash: requestHash });
          record.state = 'running'; await persist(id.key, record);
          active.set(id.key, ownControl);
          if (signal?.aborted || ownControl.signal.aborted || disposed) { record.state = 'idle'; await persist(id.key, record); return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '', toolEvents: [] }; }
          if (v2) {
            await confirmPermission(id, record, record.permission?.permissionMode);
            if (signal?.aborted || ownControl.signal.aborted || disposed) { record.state = 'idle'; await persist(id.key, record); return { status: 'cancelled', cancellationConfirmed: true, text: '', answer: '', toolEvents: [] }; }
          }
          verifySelection(c, record, record.selection);
          submitted = true;
          const response = await c.request('session/prompt', { sessionId: record.nativeSessionId, prompt: [{ type: 'text', text: input.prompt }] }, { deadlineMs: config.promptTimeoutMs ?? 0 });
          const result = await collector.result({ complete: response?.stopReason === 'end_turn' }); record.state = 'idle'; await persist(id.key, record);
          if (response?.stopReason === 'cancelled') return { ...result, status: 'cancelled', cancellationConfirmed: signal?.aborted === true || ownControl.signal.aborted, stopReason: 'cancelled' };
          if (response?.stopReason !== 'end_turn') return { ...result, status: 'failed', ok: false, stopReason: response?.stopReason, error: safeFailure(fault('DSH_ACP_TURN_INCOMPLETE', 'Native prompt did not reach end_turn.')) };
          return { ...result, status: 'completed', stopReason: 'end_turn' };
        } catch (error) {
          const rejectedBeforeSubmit = !submitted && record.state === 'configuration_failed' && !uncertain(error);
          if (!rejectedBeforeSubmit) record.state = 'unknown';
          await persist(id.key, record);
          await collector.result({ complete: false });
          // A confirmed pre-dispatch mismatch must not poison the collaboration
          // channel with an unknown result: allow explicit same-ID correction.
          if (rejectedBeforeSubmit) throw error;
          return { status: 'unknown', text: '', answer: '', toolEvents: [], limitations: ['Native prompt outcome is unconfirmed. Session is blocked; no retry, fallback or replacement was attempted.'] };
        } finally { active.delete(id.key); unsubscribe(); signal?.removeEventListener('abort', cancel); }
      });
    },
    async cancel(input) { exact(input, IDENTITY); const id = await identity(input); const control = active.get(id.key); if (!control) throw fault('DSH_ACP_NOT_ACTIVE', 'No prompt owned by this service is active.'); control.abort(); return { cancellationRequested: true }; },
    async close(input) { exact(input, IDENTITY); return lock(input, async id => { const r = await store.read(id.key); if (!r) throw fault('DSH_ACP_SESSION_NOT_FOUND', 'No registered session exists.'); if (['running', 'unknown', 'creating'].includes(r.state) || (v2 && r.state === 'configuring')) throw fault('DSH_ACP_OUTCOME_UNKNOWN', 'Unresolved session must be reconciled before retirement.'); if (sessions.has(id.key)) await (await client()).request('session/close', { sessionId: r.nativeSessionId }); r.state = 'retired'; await persist(id.key, r); sessions.delete(id.key); await store.release(id.key); return visible(r); }); },
    async dispose() { if (disposed) return; disposed = true; for (const control of active.values()) control.abort(); let cleanupError; if (clientPromise) { try { await (await clientPromise).dispose(); } catch (error) { cleanupError = error; } } await Promise.allSettled([...operations]); if (cleanupError) throw fault('DSH_ACP_CLEANUP_UNKNOWN', 'Process exit unconfirmed; ownership locks retained.'); await store.dispose(unsaved); if (unsaved.size) throw fault('DSH_ACP_CLEANUP_UNKNOWN', 'Unconfirmed session state; affected ownership locks retained.'); },
  };
  return api;
}
