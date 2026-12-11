import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { open, readFile, unlink, writeFile, rename } from 'node:fs/promises';

import { resolveAcpxPaths, resolveAcpxConfigurePaths } from '../../integrations/acpx/runtime-paths.mjs';
// Resolved lazily from this release's dependencies or an explicit package path.
const CLEANUP_MS = 5000;
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const TRACE_MAX_EVENTS = 256;
const TRACE_MAX_BYTES = 64 * 1024;
const TRACE_TEXT_LIMIT = 1024;

export function classifyExternalError(value) {
  const text = typeof value === 'string' ? value : value?.message ?? value?.error?.message ?? value?.data?.details ?? String(value ?? '');
  if (/selected model is at capacity|model is at capacity/i.test(text)) return { code: 'MODEL_AT_CAPACITY', message: text };
  if (/401\s+unauthorized|missing bearer|authentication required|not authenticated/i.test(text)) return { code: 'AUTHENTICATION_FAILED', message: text };
  if (/no rollout found for thread id|no archived rollout found for thread id/i.test(text)) return { code: 'SESSION_ROLLOUT_MISSING', message: text };
  return null;
}
function failure(code, message, details) {
  const classified = classifyExternalError(message);
  const error = new Error(classified?.message ?? message);
  error.code = classified?.code ?? code;
  if (details !== undefined) error.details = details;
  return error;
}
function nonempty(value) { return typeof value === 'string' && value.trim().length > 0; }
function sameCwd(left, right) {
  return nonempty(left) && nonempty(right) && path.resolve(left) === path.resolve(right);
}
function validate(a) {
  if (!a || !['codex', 'antigravity'].includes(a.backend)) throw failure('INVALID_INPUT', 'Invalid backend');
  if (!nonempty(a.cwd) || !path.isAbsolute(a.cwd)) throw failure('INVALID_INPUT', 'Absolute cwd required');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(a.session ?? '')) throw failure('INVALID_INPUT', 'Invalid session name');
  if (!nonempty(a.prompt)) throw failure('INVALID_INPUT', 'prompt required');
  if (a.timeout !== undefined && (!Number.isInteger(a.timeout) || a.timeout < 10 || a.timeout > 1800)) throw failure('INVALID_INPUT', 'timeout must be 10..1800 seconds');
  if (a.executionTimeout !== undefined && (!Number.isInteger(a.executionTimeout) || a.executionTimeout < 10 || a.executionTimeout > 86400)) throw failure('INVALID_INPUT', 'executionTimeout must be 10..86400 seconds');
  if (a.permissions !== undefined && !['approve-reads', 'deny-all', 'approve-all'].includes(a.permissions)) throw failure('INVALID_INPUT', 'Invalid permissions');
  if (!Array.isArray(a.argv) || !a.argv.length || !a.argv.every(v => typeof v === 'string' && !v.includes('\0')) || !nonempty(a.argv[0])) throw failure('INVALID_INPUT', 'Resolved CLI launch argv required');
  const r = a.record;
  if (!r || r.schema !== 'acpx.session.v1' || !nonempty(r.acpxRecordId) || !nonempty(r.acpSessionId)) throw failure('INVALID_INPUT', 'Full existing CLI session record required');
  if (r.closed || r.name !== a.session || !sameCwd(r.cwd, a.cwd)) throw failure('SESSION_MISMATCH', 'Expected an open session in this exact cwd');
  if (r.agentArgv && JSON.stringify(r.agentArgv) !== JSON.stringify(a.argv)) throw failure('SESSION_MISMATCH', 'Session launch argv differs from resolved CLI configuration');
  if (a.signal !== undefined && (typeof a.signal.addEventListener !== 'function' || typeof a.signal.aborted !== 'boolean')) throw failure('INVALID_INPUT', 'signal must be an AbortSignal');
  if (a.onEvent !== undefined && typeof a.onEvent !== 'function') throw failure('INVALID_INPUT', 'onEvent must be a function');
  if (a.onEvents !== undefined && typeof a.onEvents !== 'function') throw failure('INVALID_INPUT', 'onEvents must be a function');
}
// The inspected 0.23 CLI setter reconnects with allow-new. Use its engine's
// explicit strictResume seam instead. These pinned exports fail closed on upgrade.
export async function loadConfigureRuntime(testOptions={}) {
  const { engineUrl, storageUrl, locksUrl } = resolveAcpxConfigurePaths();
  const [engine, storage, locks] = await Promise.all([
    import(engineUrl), import(storageUrl), import(locksUrl),
  ]);
  const lockPathFor=testOptions.lockPathFor ?? (record=>storage.vt(record.acpxRecordId));
  return {
    withConnectedSession: engine.E, advertisedModelState: engine.q,
    applyModelSelection: engine.j, applyConfigOptionSelection: engine.O,
    resolveRequestedModelId: engine.et, resolveRequestedConfigOption: engine.$,
    readRecord: storage.R, writeRecord: storage.B,
    readTail: record => new storage.J(record).readTail(),
    async readConfigState(record) {
      try {
        const state=JSON.parse(await readFile(lockPathFor(record)+'.dsh-config.json','utf8'));
        if(!state || typeof state!=='object' || !['pending','confirmed','failed','unknown'].includes(state.state) ||
          state.recordId!==record.acpxRecordId || state.nativeSessionId!==record.acpSessionId)
          throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Configuration state identity is invalid; inspect before proceeding');
        return state;
      }
      catch(error) { if(error.code==='ENOENT')return null;throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Configuration state is unreadable; inspect before proceeding'); }
    },
    async writeConfigState(record,state) {
      const target=lockPathFor(record)+'.dsh-config.json';
      const temporary=target+'.'+randomUUID()+'.tmp';
      await writeFile(temporary,JSON.stringify({recordId:record.acpxRecordId,nativeSessionId:record.acpSessionId,...state}),{flag:'wx',mode:0o600});
      await rename(temporary,target);
    },
    async acquire(record, signal) {
      const lockPath = lockPathFor(record);
      const owner = await storage.T({signal});
      // Use the exact native guard as well as the visible turn marker. Never
      // reclaim even stale/unknown ownership here; the operator must inspect it.
      const guard = await locks.acquireFileLock(lockPath, {
        managerKey:'acpx.session-turn', lockPath:lockPath+'.guard', staleMs:Infinity,
        timeoutMs:15, retry:{retries:0}, payload:()=>owner.payload,
        shouldReclaim:()=>false, shouldRemoveStaleLock:()=>false,
      });
      const payload=JSON.stringify({...owner.payload,created_at:new Date().toISOString()});
      let fd;
      try { fd=await open(lockPath,'wx',0o600); await fd.writeFile(payload); }
      catch(error) { await fd?.close(); await guard.release(); throw failure('SESSION_LOCKED','Native session ownership is busy or unknown; inspect before configure'); }
      await fd.close();
      return async () => {
        if(!await guard.verifyStillHeld() || await readFile(lockPath,'utf8')!==payload) throw failure('SESSION_LOCKED','Native configuration lock identity changed; inspect before continuing');
        await unlink(lockPath); await guard.release();
      };
    },
  };
}
function assertConfigIdentity(snapshot, expected) {
  if (!snapshot || snapshot.schema!=='acpx.session.v1' || snapshot.closed ||
      snapshot.acpxRecordId!==expected.acpxRecordId || snapshot.acpSessionId!==expected.acpSessionId ||
      snapshot.agentSessionId!==expected.agentSessionId || snapshot.name!==expected.name ||
      !sameCwd(snapshot.cwd,expected.cwd) || JSON.stringify(snapshot.agentArgv)!==JSON.stringify(expected.agentArgv)) {
    throw failure('SESSION_MISMATCH','Session identity changed during configure; no replacement is allowed');
  }
}
function confirmConfig(record, requested) {
  const options=record.acpx?.config_options ?? [];
  if(requested.model!==undefined && record.acpx?.current_model_id!==requested.model &&
      !options.some(o=>o.category==='model' && o.currentValue===requested.model)) throw failure('CONFIGURATION_MISMATCH','Model was not confirmed; do not send');
  if(requested.reasoning_effort!==undefined && !options.some(o=>o.category==='thought_level' && o.currentValue===requested.reasoning_effort)) throw failure('CONFIGURATION_MISMATCH','Effort was not confirmed; do not send');
}
/** No prompt, ensure, replacement session or retry. Caller holds shared session lock. */
export async function strictConfigure(a, dependencies={}) {
  validate({...a,prompt:'configuration control'});
  if(a.model===undefined && a.reasoning_effort===undefined)throw failure('INVALID_INPUT','Provide model or reasoning_effort');
  if(typeof a.checkIdle!=='function')throw failure('INVALID_INPUT','Known idle verifier required');
  const check=()=>{if(a.signal?.aborted)throw failure('ABORTED','Configuration aborted');};
  check();
  const api=await (dependencies.loadConfigureRuntime ?? loadConfigureRuntime)();
  check();
  const release=await api.acquire(a.record,a.signal);
  let mutationStarted=false, acknowledged=[];
  try {
    const prior=await api.readConfigState(a.record);
    if(prior && !['confirmed','failed'].includes(prior.state))throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Previous configuration outcome is unknown; inspect without retrying');
    check(); await a.checkIdle(); check();
    const record=await api.readRecord(a.record.acpxRecordId);
    assertConfigIdentity(record,a.record);
    const tail=await api.readTail(record);
    // No owner is not enough: a partial/unsettled journal is an unknown turn.
    if(!tail || tail.requestId!==null || tail.activePartial || (record.lastRequestId && !tail.activeAnchored))
      throw failure('SESSION_OUTCOME_UNKNOWN','Previous turn is not confirmed settled; inspect before configure');
    const authority={signal:a.signal,assertActive:check};
    const request={model:a.model,reasoning_effort:a.reasoning_effort};
    await api.writeConfigState(record,{state:'pending',requested:request});
    mutationStarted=true;
    const control=task=>bounded(task,dependencies.controlTimeoutMs??(a.timeout??180)*1000,'Configuration control');
    const result=await api.withConnectedSession({
      sessionRecordId:record.acpxRecordId,
      strictResume:true,resumePolicy:'same-session-only',authority,
      timeoutMs:(a.timeout??180)*1000,
      permissionMode:a.permissions??'approve-reads',nonInteractivePermissions:a.cliConfig?.nonInteractivePermissions??'deny',
      authPolicy:a.cliConfig?.authPolicy,
      replacingConfigOption:{key:a.model!==undefined?'model':a.backend==='codex'?'reasoning_effort':'thought_level'},
      loadRecord:async()=>structuredClone(record),
      saveRecord:async snapshot=>{assertConfigIdentity(snapshot,a.record);await api.writeRecord(snapshot);},
      onClientAvailable:()=>check(),
      run:async ({client,sessionId,record:current})=>{
        check(); assertConfigIdentity(current,a.record);
        if(sessionId!==a.record.acpSessionId)throw failure('SESSION_MISMATCH','Native session changed during strict reconnect');
        if(a.model!==undefined) {
          const models=api.advertisedModelState(current.acpx);
          const resolved=api.resolveRequestedModelId({requestedModel:a.model,models,agentCommand:current.agentCommand});
          const response=await control(()=>client.setSessionModel(sessionId,a.model,models,authority));
          current.acpx=api.applyModelSelection(current.acpx,a.model,response,resolved);
          check();confirmConfig(current,{model:a.model});await api.writeRecord(current);acknowledged.push('model');
        }
        if(a.reasoning_effort!==undefined) {
          check();
          const key=a.backend==='codex'?'reasoning_effort':'thought_level';
          const models=api.advertisedModelState(current.acpx);
          const {modelConfigId,resolvedValue}=api.resolveRequestedConfigOption({configId:key,value:a.reasoning_effort,models,agentCommand:current.agentCommand});
          const response=await control(()=>client.setSessionConfigOption(sessionId,key,a.reasoning_effort,models,authority));
          current.acpx=api.applyConfigOptionSelection(current.acpx,key,a.reasoning_effort,response,modelConfigId,resolvedValue);
          check();confirmConfig(current,a);await api.writeRecord(current);acknowledged.push('reasoning_effort');
        }
      },
    });
    check(); assertConfigIdentity(result.record,a.record);confirmConfig(result.record,a);
    const confirmed=await api.readRecord(a.record.acpxRecordId);
    assertConfigIdentity(confirmed,a.record);confirmConfig(confirmed,a);
    await api.writeConfigState(record,{state:'confirmed',requested:request});
    return confirmed;
  } catch(error) {
    if(mutationStarted) {
      // Any uncertain transport, identity, persistence or timeout stays blocked.
      // A definitive native invalid-parameter response may be corrected explicitly.
      const known=error?.code===-32602 || error?.code==='REQUESTED_MODEL_UNSUPPORTED';
      await api.writeConfigState(a.record,{state:known?'failed':'unknown',acknowledged}).catch(()=>{});
      throw failure(known?'CONFIGURATION_FAILED':'CONFIGURATION_OUTCOME_UNKNOWN',
        known?'Configuration rejected; explicitly configure before sending':'Configuration outcome is unknown; inspect before sending or reconfiguring',
        {causeCode:error?.code,acknowledged});
    }
    throw error;
  } finally { await release(); }
}
export async function assertConfigurationReady(record, dependencies={}) {
  const api=await (dependencies.loadConfigureRuntime ?? loadConfigureRuntime)();
  const state=await api.readConfigState(record);
  if(state && (state.state!=='confirmed' || state.recordId!==record.acpxRecordId || state.nativeSessionId!==record.acpSessionId))
    throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Previous configuration is incomplete or unknown; inspect before sending');
}
function canInitializeFirstTurn(record) {
  return Array.isArray(record.messages) && record.messages.length === 0 &&
    record.acpx?.session_origin === 'new' && !record.importedFrom;
}
function assertIdentity(value, record, cwd, isStatus = false, allowInitialNativeChange = false) {
  if (!value || value.acpxRecordId !== record.acpxRecordId || !nonempty(value.backendSessionId) ||
      (!allowInitialNativeChange && value.backendSessionId !== record.acpSessionId) ||
      (!allowInitialNativeChange && record.agentSessionId && value.agentSessionId !== record.agentSessionId) ||
      !sameCwd(isStatus ? value.details?.cwd : value.cwd, cwd) ||
      (isStatus && value.details?.closed)) {
    throw failure('SESSION_MISMATCH', 'Existing record/native session identity changed; no replacement is allowed');
  }
}
// A public projection, not a raw transport dump. Tool text is intentionally NOT
// copied: ACPX derives it from rawInput/rawOutput. Unknown event types fail closed.
export function sanitizeEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const markers = [event.type, event.stream, event.tag, event.kind, event.role, event.channel,
    event.meta?.origin, event.meta?.kind, event.meta?.source];
  if (markers.some(v => typeof v === 'string' && /thought|reasoning|analysis|^think$/i.test(v))) return null;
  if (event.type === 'text_delta') {
    if (event.stream !== 'output' || event.tag !== 'agent_message_chunk' || typeof event.text !== 'string') return null;
    return { type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: redactPublicText(event.text) };
  }
  const allowedFields = {
    tool_call: ['tag', 'status', 'toolCallId', 'kind'],
    status: ['tag', 'status'],
    turn_result: ['status', 'stopReason'],
  };
  if (!Object.hasOwn(allowedFields, event.type)) return null;
  const fields = allowedFields[event.type];
  const out = { type: event.type };
  for (const key of fields) if (typeof event[key] === 'string') {
    const value = redactPublicText(event[key]);
    out[key] = value.slice(0, 160);
    if (value.length > 160) out.truncated = true;
  }
  if (event.type === 'turn_result' && event.backendReported === true) out.backendReported = true;
  return out;
}
function redactPublicText(text) {
  return text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat)-?[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\b(api[_-]?key|access[_-]?token|authorization|password|secret)\s*[:=]\s*([^\s,;]+)/gi, '$1=[REDACTED]');
}
function createTrace() {
  // Includes array delimiters; each additional entry also needs a comma.
  return { events: [], bytes: 2, truncated: false };
}
function addTrace(trace, event) {
  const item = sanitizeEvent(event);
  if (!item) return;
  if (item.truncated) trace.truncated = true;
  if (typeof item.text === 'string' && item.text.length > TRACE_TEXT_LIMIT) {
    item.text = item.text.slice(0, TRACE_TEXT_LIMIT);
    item.truncated = true;
    trace.truncated = true;
  }
  const size = Buffer.byteLength(JSON.stringify(item));
  const important = item.type === 'turn_result' || item.tag === 'agent_message_chunk';
  while (trace.events.length >= TRACE_MAX_EVENTS || trace.bytes + size + (trace.events.length ? 1 : 0) > TRACE_MAX_BYTES) {
    trace.truncated = true;
    if (!important || !trace.events.length) return;
    const index = trace.events.findIndex(e => e.type !== 'turn_result' && e.tag !== 'agent_message_chunk');
    const removed = trace.events.splice(index >= 0 ? index : 0, 1)[0];
    trace.bytes -= Buffer.byteLength(JSON.stringify(removed)) + (trace.events.length ? 1 : 0);
  }
  trace.bytes += size + (trace.events.length ? 1 : 0);
  trace.events.push(item);
}

// A burst budget, NOT transport backpressure: ACPX 0.23's synchronous parser
// pushes into its own unbounded AsyncEventQueue. Never await disk in that iterator.
// One callback at a time; bounds include in-flight data. Batch acknowledgement
// means durable delivery, not enqueue. Legacy callbacks remain serial.
function createEventSink(onEvent, onEvents, timeoutMs = 1000, finishMs = 30000) {
  const queue = [];
  const maxCount = 16384, maxBytes = 8 * 1024 * 1024;
  let queuedBytes = 0, admitted = 0, worker = null, closed = false, disabled = false;
  let droppedEvents = 0, uncertain = false, reason;
  const markGap = (code, count = 1) => { reason ??= code; droppedEvents += count; };
  const disable = code => {
    if (disabled) return;
    disabled = true;
    markGap(code, queue.length);
    queue.length = 0;
    queuedBytes = 0;
    admitted = 0;
  };
  async function drain() {
    while (queue.length && !disabled) {
      const batch = [];
      let size = 0;
      while (queue.length && batch.length < (onEvents ? 256 : 1)) {
        const next = queue[0];
        if (batch.length && size + next.size > 256 * 1024) break;
        queue.shift(); batch.push(next.event); size += next.size;
      }
      try { await bounded(() => onEvents ? onEvents(batch) : onEvent(batch[0]), timeoutMs, 'Public event sink'); }
      catch (error) {
        // Rejection/timeout does not prove an in-flight write did not commit.
        uncertain = true;
        disable(error?.code === 'CLEANUP_TIMEOUT' ? 'EVENT_SINK_TIMEOUT' : 'EVENT_SINK_FAILED');
      }
      finally { if (!disabled) { queuedBytes -= size; admitted -= batch.length; } }
      if (queue.length && !disabled) await new Promise(resolve => setImmediate(resolve));
    }
  }
  function startDrain() {
    if (worker || !queue.length || disabled) return;
    worker = drain().catch(() => { uncertain = true; disable('EVENT_SINK_FAILED'); }).finally(() => { worker = null; startDrain(); });
  }
  return {
    push(source) {
      if ((!onEvent && !onEvents) || closed) return;
      const event = sanitizeEvent(source);
      if (!event) return;
      if (disabled) { markGap(reason); return; }
      const size = Buffer.byteLength(JSON.stringify(event));
      if (admitted >= maxCount || queuedBytes + size > maxBytes) {
        markGap('EVENT_SINK_OVERFLOW');
        return;
      }
      queue.push({ event, size });
      queuedBytes += size; admitted++;
      startDrain();
    },
    async finish(signal) {
      closed = true;
      if (worker) {
        // A progressing backlog is not a stalled callback. Cancellation has a
        // shorter grace, including aborts arriving during a normal final drain.
        let abortTimer, onAbort;
        const cancelled = new Promise((_, reject) => {
          onAbort = () => { abortTimer ??= setTimeout(() => reject(failure('EVENT_SINK_DRAIN_LIMIT', 'Cancelled event drain exhausted its grace')), 2000); };
          signal?.addEventListener('abort', onAbort, { once: true });
          if (signal?.aborted) onAbort();
        });
        try { await bounded(() => Promise.race([(async () => { while (worker) await worker; })(), cancelled]), finishMs, 'Public event drain'); }
        catch { uncertain = true; disable('EVENT_SINK_DRAIN_LIMIT'); }
        finally { clearTimeout(abortTimer); signal?.removeEventListener('abort', onAbort); }
      }
      return reason ? {
        eventWarning: `Public event delivery incomplete (${reason}); do not treat the live stream as complete.`,
        eventGap: { code: reason, droppedEvents: uncertain ? null : droppedEvents, deliveryUncertain: true },
      } : {};
    },
  };
}
function finishTrace(trace) {
  const counts = {};
  for (const event of trace.events) counts[event.type] = (counts[event.type] ?? 0) + 1;
  return {
    traceAvailable: true,
    trace: trace.events,
    summary: {
      eventCount: trace.events.length,
      counts,
      truncated: trace.truncated,
    },
  };
}
function assertConfiguration(status, record) {
  const state = record.acpx ?? {};
  const model = state.current_model_id;
  if (model && status.models?.currentModelId !== model) throw failure('CONFIGURATION_MISMATCH', 'Saved model changed; configure explicitly before sending');
  const current = status.details?.configOptions ?? [];
  const expected = new Map((state.config_options ?? [])
    .filter(o => ['model', 'thought_level'].includes(o.category))
    .map(o => [o.id, o.currentValue]));
  for (const [key, value] of Object.entries(state.desired_config_options ?? {})) expected.set(key, value);
  for (const [id, value] of expected) {
    if (!current.some(o => o.id === id && o.currentValue === value)) throw failure('CONFIGURATION_MISMATCH', `Saved option ${id} is not confirmed`);
  }
}
async function bounded(task, ms, label) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
      timer = setTimeout(() => reject(failure('CLEANUP_TIMEOUT', `${label} did not settle within ${ms}ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

/**
 * Send exactly one turn to an EXISTING CLI-owned record. No helper ensure/new/retry.
 * ACPX 0.23.0 same-session-only itself allows replacing an unprompted new native
 * session on ACP -32603. Accept that initialization ONLY for a supplied record
 * with messages:[], session_origin:new and no importedFrom; report both IDs.
 * Every nonempty/history-bearing record remains strict. Refresh sessions show
 * before the next call. The shared API does not expose strictResume to disable
 * its internal empty-session exception; this helper never retries a failed turn.
 * Required: backend, absolute cwd, session name, prompt, record (full `sessions show`
 * object), argv (CLI-resolved launch argv including argv[0]). timeout is a legacy
 * caller observation hint; it never cancels execution. executionTimeout optionally
 * sets a distinct execution budget in seconds (no default). signal is explicit
 * cancellation only; permissions defaults to approve-reads.
 * onEvents(publicEvents) is preferred; otherwise onEvent(publicEvent) remains
 * serial. A callback Promise must acknowledge durable delivery, not enqueue.
 * Both receive complete public assistant deltas, sanitized tool/status metadata,
 * and a backendReported notification, NEVER overall job success. Limits include
 * in-flight data: 16384 events/8 MiB burst budget, batches of 256/256 KiB (one
 * larger bounded event allowed). Callback stall=1s; final drain=30s, shortened to
 * 2s on cancellation. eventWarning/eventGap explicitly mark incomplete delivery;
 * null droppedEvents means in-flight delivery is uncertain, not a known loss.
 * A timed-out callback cannot be stopped and may finish later. This is NOT ACP
 * transport backpressure: ACPX's synchronous producer queue has no bounded API.
 * Caller owns CLI global/project config resolution. Optional cliConfig passes resolved
 * authCredentials/authPolicy/permissionPolicy/nonInteractivePermissions; this helper
 * never reads, re-merges or writes config. Explicit permissions overrides its mode.
 * ACPX replays persisted session_options.model / desired_config_options on reconnect.
 * Public shared API has no atomic expected-native-id CAS: callers must serialize
 * lifecycle/configuration changes to this record while a turn is in flight.
 * The second argument is an in-memory test seam, never serialized caller input.
 */
export async function sharedSend(a, dependencies = {}) {
  validate(a);
  const record = structuredClone(a.record);
  if (a.signal?.aborted) throw failure('ABORTED', 'Send aborted before admission');
  await (dependencies.assertConfigurationReady ?? assertConfigurationReady)(record);
  const api = await (dependencies.loadRuntime ?? (() => import(resolveAcpxPaths().runtimeUrl)))();
  if (a.signal?.aborted) throw failure('ABORTED', 'Send aborted before admission');
  // Observation deadlines belong to the caller. Only an explicitly requested
  // execution budget is allowed to reach ACPX or cancel this turn.
  const timeoutMs = a.executionTimeout === undefined ? undefined : a.executionTimeout * 1000;
  const config = a.cliConfig ?? {};
  const runtime = api.createSharedAcpRuntime({
    cwd: a.cwd,
    agentRegistry: api.createAgentRegistry({ overrides: { [a.backend]: [...a.argv] } }),
    permissionMode: a.permissions ?? config.permissionMode ?? 'approve-reads',
    nonInteractivePermissions: config.nonInteractivePermissions ?? 'deny',
    ...(config.permissionPolicy !== undefined ? { permissionPolicy: config.permissionPolicy } : {}),
    ...(config.authCredentials !== undefined ? { authCredentials: config.authCredentials } : {}),
    ...(config.authPolicy !== undefined ? { authPolicy: config.authPolicy } : {}),
    timeoutMs,
    ttlMs: 30000,
  });
  let turn, timer, abortHandler, interrupted, primaryError, result, text = '', bytes = 0, finished = false;
  const trace = createTrace();
  const sink = createEventSink(a.onEvent, a.onEvents, dependencies.sinkTimeoutMs ?? 1000, dependencies.sinkFinishMs ?? 30000);
  let eventDelivery = {};
  const cleanupErrors = [];
  const deadline = new Promise((_, reject) => {
    const interrupt = error => { interrupted ??= error; reject(interrupted); };
    if (timeoutMs !== undefined) timer = (dependencies.setTimeout ?? setTimeout)(() => interrupt(failure('EXECUTION_TIMEOUT', 'Explicit shared execution deadline exceeded')), timeoutMs);
    abortHandler = () => interrupt(failure('ABORTED', 'Shared send aborted'));
    a.signal?.addEventListener('abort', abortHandler, { once: true });
    if (a.signal?.aborted) abortHandler();
  });
  const checkActive = () => {
    if (interrupted) throw interrupted;
    if (finished) throw primaryError ?? failure('ABORTED', 'Send has already settled');
  };
  const work = async () => {
    checkActive();
    // findSession is exact-cwd and never starts an agent. ensureSession is deliberately
    // not used: even an earlier existence check cannot make ensure creation-free.
    const handle = await runtime.findSession({ sessionKey: a.session, agent: a.backend, cwd: a.cwd });
    checkActive();
    assertIdentity(handle, record, a.cwd);
    const before = await runtime.getStatus({ handle });
    checkActive();
    assertIdentity(before, record, a.cwd, true);
    assertConfiguration(before, record);
    // 0.23.0 hardcodes same-session-only/requireSharedRuntime, but its reconnect
    // engine has the documented empty-new-session exception above. Never retry
    // here. Use turn.cancel (request-targeted), never runtime.cancel.
    const requestId = randomUUID();
    turn = runtime.startTurn({ handle, text: a.prompt, mode: 'prompt', requestId, timeoutMs, signal: a.signal });
    // Observe this separate promise even if admission fails before prompt dispatch.
    turn.promptStarted.catch(() => {});
    const collect = async () => {
      let collected = 0;
      for await (const event of turn.events) {
        // Let disk callbacks/cancellation run during an already-buffered ACP burst;
        // do not wait for persistence and relocate the backlog into ACPX.
        if (++collected % 64 === 0) await new Promise(resolve => setImmediate(resolve));
        checkActive();
        addTrace(trace, event);
        sink.push(event);
        if (event.type === 'error') throw failure(event.code ?? 'TURN_FAILED', event.message);
        if (event.type !== 'text_delta' || event.stream !== 'output' || event.tag !== 'agent_message_chunk') continue;
        if (typeof event.text !== 'string') throw failure('INVALID_EVENT', 'Malformed assistant text event');
        const publicEvent = sanitizeEvent(event);
        if (!publicEvent) continue;
        bytes += Buffer.byteLength(publicEvent.text);
        if (bytes > OUTPUT_LIMIT) throw failure('OUTPUT_LIMIT', 'Assistant output exceeded 16 MiB');
        text += publicEvent.text;
      }
    };
    const [terminal] = await Promise.all([turn.result, collect()]);
    const terminalEvent = { type: 'turn_result', status: terminal.status, stopReason: terminal.stopReason, backendReported: true };
    addTrace(trace, terminalEvent);
    sink.push(terminalEvent);
    checkActive();
    if (terminal.status !== 'completed' || terminal.stopReason !== 'end_turn') {
      throw failure(terminal.error?.code ?? 'TURN_INCOMPLETE', terminal.error?.message ?? 'Shared turn did not complete normally', {
        status: terminal.status, stopReason: terminal.stopReason, detailCode: terminal.error?.detailCode,
      });
    }
    const after = await runtime.getStatus({ handle });
    checkActive();
    assertIdentity(after, record, a.cwd, true, canInitializeFirstTurn(record));
    assertConfiguration(after, record);
    const firstTurnInitialized = after.backendSessionId !== record.acpSessionId ||
      (Boolean(record.agentSessionId) && after.agentSessionId !== record.agentSessionId);
    return {
      ok: true, text: text.slice(-64000), truncated: text.length > 64000,
      stopReason: terminal.stopReason, recordId: record.acpxRecordId,
      nativeSessionId: after.backendSessionId, agentSessionId: after.agentSessionId,
      ...(firstTurnInitialized ? { firstTurnInitialized: true,
        previousNativeSessionId: record.acpSessionId, previousAgentSessionId: record.agentSessionId } : {}),
      requestId, model: after.models?.currentModelId,
      configOptions: after.details?.configOptions,
      configurationValidation: 'persisted-model-and-options',
      ...finishTrace(trace),
      ...(record.acpx?.desired_mode_id ? { desiredMode: record.acpx.desired_mode_id,
        modeVerified: false, warnings: ['Shared getStatus exposes saved config options, not live session-mode confirmation.'] } : {}),
    };
  };
  try { result = await Promise.race([work(), deadline]); }
  catch (error) { primaryError = error; }
  finally {
    finished = true;
    (dependencies.clearTimeout ?? clearTimeout)(timer);
    a.signal?.removeEventListener('abort', abortHandler);
    if (primaryError && turn) {
      try { await bounded(() => turn.cancel({ reason: primaryError.code ?? 'send_failed' }), CLEANUP_MS, 'Targeted turn cancellation'); }
      catch (error) { cleanupErrors.push({ code: error.code, message: error.message }); }
    }
    // shutdown only detaches: cancellation above MUST precede it. Cleanup is bounded
    // independently of the send deadline; failure to confirm cleanup is never success.
    try { await bounded(() => runtime.shutdown(), CLEANUP_MS, 'Shared runtime shutdown'); }
    catch (error) { cleanupErrors.push({ code: error.code, message: error.message }); }
    eventDelivery = await sink.finish(a.signal);
  }
  if (primaryError || cleanupErrors.length) {
    const error = primaryError ?? failure('CLEANUP_FAILED', 'Shared runtime cleanup failed');
    error.details = { ...error.details, recordId: record.acpxRecordId, nativeSessionId: record.acpSessionId,
      partialText: text.slice(-16000), ...finishTrace(trace), ...eventDelivery, ...(cleanupErrors.length ? { cleanupErrors } : {}) };
    throw error;
  }
  return { ...result, ...eventDelivery };
}
