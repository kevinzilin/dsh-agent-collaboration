import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, unlink, writeFile, rename } from 'node:fs/promises';
import { normalizeConfigurationFailure } from './configuration-error.mjs';
import { uncertainQueueCode } from '../../integrations/collab-core/projection.mjs';
import { createStreamRedactor, redactText } from '../../integrations/collab-core/stream-redaction.mjs';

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
    async verifyRetiredTurn(record, tail, signal) {
      // Re-read only the last event into the page. An anchored but empty or
      // mismatched log is not evidence that THIS request finished.
      const page = await new storage.J(record).read(signal, {after:tail.sequence-1,maxBytes:65536});
      const [last] = page.events;
      return page.events.length===1 && page.sequence===tail.sequence && page.activeAnchored &&
        !page.activePartial && page.requestId===null && last.type==='turn_result' &&
        last.requestId===record.lastRequestId && last.result?.status==='completed' && last.result.stopReason==='end_turn';
    },
    async guardAbsentOwner(record, signal) {
      // Match acpx 0.23's queueLockFilePath + lease mutation guard. A CLI
      // health probe alone collapses unreadable/stale leases into 'no owner'.
      const queueDir=path.join(storage.gt(),'..','queues');
      await mkdir(queueDir,{recursive:true,mode:0o700});
      const key=createHash('sha256').update(record.acpxRecordId).digest('hex').slice(0,24);
      const lease=path.join(await realpath(queueDir),key+'.lock');
      const owner=await storage.T({signal});
      const guard=await locks.acquireFileLock(lease,{
        managerKey:'acpx.queue-lease-mutation',lockPath:lease+'.guard',staleMs:Infinity,
        timeoutMs:15,retry:{retries:0},payload:()=>owner.payload,
        shouldReclaim:()=>false,shouldRemoveStaleLock:()=>false,
      }).catch(()=>{throw failure('SESSION_LOCKED','Queue ownership is changing or unverified');});
      try {
        const absent=await lstat(lease).then(()=>false,e=>e.code==='ENOENT');
        if(!absent || !await guard.verifyStillHeld())throw failure('SESSION_STATUS_UNKNOWN','Queue lease is present or unreadable');
        return async()=>guard.release();
      } catch(error) {await guard.release();throw error;}
    },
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
// codex-acp returns the full option list. Never treat acpx's fallback to
// the requested value in applyModelSelection as acknowledgement by Codex.
export function confirmCodexOption(response, id, value) {
  const options=response?.configOptions;
  const matches=Array.isArray(options) ? options.filter(o=>o?.id===id) : [];
  if(matches.length!==1 || matches[0].currentValue!==value)
    throw failure('CONFIGURATION_MISMATCH','Codex did not confirm the requested session option');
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
  let mutationStarted=false, acknowledged=[], phase='verify', releaseLease;
  try {
    const prior=await api.readConfigState(a.record);
    if(prior?.state==='failed' && prior.firstTurnRejected===true)
      throw failure('CONFIGURATION_FAILED','The empty first turn was rejected. Send a new request with an explicitly corrected selection in the original session.');
    if(prior && !['confirmed','failed'].includes(prior.state))throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Previous configuration outcome is unknown; inspect without retrying');
    check();
    if(a.backend==='codex')releaseLease=await api.guardAbsentOwner(a.record,a.signal);
    check(); const ownerState=await a.checkIdle(); check();
    const record=await api.readRecord(a.record.acpxRecordId);
    assertConfigIdentity(record,a.record);
    if(ownerState==='retired') {
      if(a.backend!=='codex' || record.pid!=null || record.lastAgentExitSignal!=='SIGTERM' ||
        record.lastAgentExitCode!=null || record.lastAgentDisconnectReason!=='process_exit' ||
        !nonempty(record.lastRequestId) || !record.messages?.length ||
        ['lastRequestId','lastAgentExitAt','lastPromptAt','lastSeq'].some(k=>record[k]!==a.record[k]) ||
        !(Date.parse(record.lastAgentExitAt)>=Date.parse(record.lastPromptAt)))
        throw failure('SESSION_STATUS_UNKNOWN','Cannot verify the retired Codex owner');
    }
    const tail=await api.readTail(record);
    // No owner is not enough: a partial/unsettled journal is an unknown turn.
    if(!tail || tail.requestId!==null || tail.activePartial || (record.lastRequestId && !tail.activeAnchored))
      throw failure('SESSION_OUTCOME_UNKNOWN','Previous turn is not confirmed settled; inspect before configure');
    if(ownerState==='retired' && (!Number.isSafeInteger(tail.sequence) || tail.sequence<1 ||
      tail.messageSequence!==record.lastSeq || !await api.verifyRetiredTurn(record,tail,a.signal)))
      throw failure('SESSION_OUTCOME_UNKNOWN','No matching completed turn for the retired Codex owner');
    check();
    const authority={signal:a.signal,assertActive:check};
    const request={model:a.model,reasoning_effort:a.reasoning_effort};
    phase='persist';
    await api.writeConfigState(record,{state:'pending',requested:request});
    mutationStarted=true;
    phase='resume';
    const control=task=>bounded(task,dependencies.controlTimeoutMs??(a.timeout??180)*1000,'Configuration control');
    const result=await api.withConnectedSession({
      sessionRecordId:record.acpxRecordId,
      strictResume:true,resumePolicy:'same-session-only',authority,
      timeoutMs:(a.timeout??180)*1000,
      permissionMode:a.permissions??'approve-reads',nonInteractivePermissions:a.cliConfig?.nonInteractivePermissions??'deny',
      authPolicy:a.cliConfig?.authPolicy,
      replacingConfigOption:{key:a.model!==undefined?'model':a.backend==='codex'?'reasoning_effort':'thought_level'},
      loadRecord:async()=>structuredClone(record),
      saveRecord:async snapshot=>{assertConfigIdentity(snapshot,a.record);try {await api.writeRecord(snapshot);} catch(error) {phase='persist';throw error;}},
      onClientAvailable:()=>check(),
      run:async ({client,sessionId,record:current})=>{
        check(); assertConfigIdentity(current,a.record);
        if(sessionId!==a.record.acpSessionId)throw failure('SESSION_MISMATCH','Native session changed during strict reconnect');
        if(a.model!==undefined) {
          phase='configure_model';
          const models=api.advertisedModelState(current.acpx);
          const resolved=api.resolveRequestedModelId({requestedModel:a.model,models,agentCommand:current.agentCommand});
          const response=await control(()=>client.setSessionModel(sessionId,a.model,models,authority));
          phase='verify';
          if(a.backend==='codex')confirmCodexOption(response,models?.configId??'model',a.model);
          current.acpx=api.applyModelSelection(current.acpx,a.model,response,resolved);
          phase='verify';check();confirmConfig(current,{model:a.model});
          phase='persist';await api.writeRecord(current);acknowledged.push('model');
        }
        if(a.reasoning_effort!==undefined) {
          check();phase='configure_effort';
          const key=a.backend==='codex'?'reasoning_effort':'thought_level';
          const models=api.advertisedModelState(current.acpx);
          const {modelConfigId,resolvedValue}=api.resolveRequestedConfigOption({configId:key,value:a.reasoning_effort,models,agentCommand:current.agentCommand});
          const response=await control(()=>client.setSessionConfigOption(sessionId,key,a.reasoning_effort,models,authority));
          phase='verify';
          if(a.backend==='codex') {
            confirmCodexOption(response,key,a.reasoning_effort);
            if(a.model!==undefined)confirmCodexOption(response,modelConfigId??'model',a.model);
          }
          current.acpx=api.applyConfigOptionSelection(current.acpx,key,a.reasoning_effort,response,modelConfigId,resolvedValue);
          phase='verify';check();confirmConfig(current,a);
          phase='persist';await api.writeRecord(current);acknowledged.push('reasoning_effort');
        }
      },
    });
    phase='verify';check(); assertConfigIdentity(result.record,a.record);confirmConfig(result.record,a);
    const confirmed=await api.readRecord(a.record.acpxRecordId);
    assertConfigIdentity(confirmed,a.record);confirmConfig(confirmed,a);
    phase='persist';await api.writeConfigState(record,{state:'confirmed',requested:request});
    return confirmed;
  } catch(error) {
    if(mutationStarted) {
      // Any uncertain transport, identity, persistence or timeout stays blocked.
      // A definitive native invalid-parameter response may be corrected explicitly.
      const controlling=phase==='configure_model'||phase==='configure_effort';
      const invalidParam=error?.code===-32602 || error?.acp?.code===-32602;
      const known=controlling && (invalidParam || ['ACP_MODEL_UNSUPPORTED','REQUESTED_MODEL_UNSUPPORTED'].includes(error?.code));
      const details=normalizeConfigurationFailure(known && invalidParam ? {code:-32602} : error,phase,acknowledged);
      await api.writeConfigState(a.record,{state:known?'failed':'unknown',...details}).catch(()=>{});
      throw failure(known?'CONFIGURATION_FAILED':'CONFIGURATION_OUTCOME_UNKNOWN',
        known?'Configuration rejected; explicitly configure before sending':'Configuration outcome is unknown; inspect before sending or reconfiguring',
        details);
    }
    throw error;
  } finally { try { await releaseLease?.(); } finally { await release(); } }
}
export async function assertConfigurationReady(record, dependencies={}) {
  const api=await (dependencies.loadConfigureRuntime ?? loadConfigureRuntime)();
  const state=await api.readConfigState(record);
  if(state?.state==='failed' && state.recordId===record.acpxRecordId && state.nativeSessionId===record.acpSessionId)
    throw failure('CONFIGURATION_FAILED','Configuration was rejected; explicitly correct it before sending');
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
const redactPublicText = redactText;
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
// The second sessions/show is an observation, not authority to change the
// caller's requested selection or the IDs confirmed by configure.
function assertBoundSelection(expected, record, status) {
  if (!expected) return;
  if ((expected.recordId!==undefined && expected.recordId!==record.acpxRecordId) ||
      (expected.nativeSessionId!==undefined && expected.nativeSessionId!==record.acpSessionId) ||
      (expected.agentSessionId!==undefined && expected.agentSessionId!==record.agentSessionId))
    throw failure('SESSION_MISMATCH','Configured native session no longer matches the selected record');
  const options = status ? status.details?.configOptions : record.acpx?.config_options;
  const model = status ? status.models?.currentModelId : record.acpx?.current_model_id;
  const saved = record.acpx?.session_options?.model;
  if (expected.model!==undefined && (model!==expected.model || (saved!==undefined && saved!==expected.model) ||
      options?.some(o=>o.category==='model' && o.currentValue!==expected.model)))
    throw failure('CONFIGURATION_MISMATCH','Selected model changed before or during the turn');
  if (expected.reasoningEffort!==undefined && !options?.some(o=>o.category==='thought_level' && o.currentValue===expected.reasoningEffort))
    throw failure('CONFIGURATION_MISMATCH','Selected effort changed before or during the turn');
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
function queueFailure(value) {
  const detailCode = uncertainQueueCode(value);
  if (detailCode) return failure('SESSION_OUTCOME_UNKNOWN', 'Queue delivery or completion is unconfirmed; inspect this request without resubmitting.', {detailCode});
}
// Some Codex adapters wrap a refusal in an ordinary end_turn. Match only a
// complete, standalone diagnostic for the actual model, never a substring of
// the assistant's answer, a quoted transcript or a tool result.
function codexRefusal(text, model) {
  if (!nonempty(model) || text.length>2048) return;
  const body=text.trim().replaceAll('\r\n','\n');
  const warning='Warning: Model metadata for `'+model+'` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.';
  const message=body.startsWith(warning+'\n') ? body.slice(warning.length).trimStart() : body;
  if (message===`The '${model}' model is not supported when using Codex with a ChatGPT account.`)
    return failure('MODEL_UNSUPPORTED','Codex rejected the selected model for this account.');
  if (/^(?:The )?selected model is at capacity\. Please try a different model\.$/i.test(message))
    return failure('MODEL_AT_CAPACITY','The selected model is at capacity.');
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
  const expected = structuredClone(dependencies.expectedSelection ?? a.executionConfig);
  assertBoundSelection(expected, record);
  if (a.signal?.aborted) throw failure('ABORTED', 'Send aborted before admission');
  await (dependencies.assertConfigurationReady ?? assertConfigurationReady)(record);
  const api = dependencies.createRuntime ? null : await (dependencies.loadRuntime ?? (() => import(resolveAcpxPaths().runtimeUrl)))();
  if (a.signal?.aborted) throw failure('ABORTED', 'Send aborted before admission');
  // Observation deadlines belong to the caller. Only an explicitly requested
  // execution budget is allowed to reach ACPX or cancel this turn.
  const timeoutMs = a.executionTimeout === undefined ? undefined : a.executionTimeout * 1000;
  const config = a.cliConfig ?? {};
  const runtime = dependencies.createRuntime ? await dependencies.createRuntime() : api.createSharedAcpRuntime({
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
  let turn, timer, abortHandler, interrupted, primaryError, result, text = '', bytes = 0, finished = false, confirmedRefusal;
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
    assertBoundSelection(expected, record, before);
    // 0.23.0 hardcodes same-session-only/requireSharedRuntime, but its reconnect
    // engine has the documented empty-new-session exception above. Never retry
    // here. Use turn.cancel (request-targeted), never runtime.cancel.
    const requestId = a.requestId ?? randomUUID();
    turn = runtime.startTurn({ handle, text: a.prompt, mode: 'prompt', requestId, timeoutMs, signal: a.signal });
    // Observe this separate promise even if admission fails before prompt dispatch.
    turn.promptStarted.catch(() => {});
    const collect = async () => {
      const stream = createStreamRedactor();
      let collected = 0, rawBytes = 0;
      const publish = part => {
        if (!part) return;
        bytes += Buffer.byteLength(part);
        if (bytes > OUTPUT_LIMIT) throw failure('OUTPUT_LIMIT', 'Assistant output exceeded 16 MiB');
        const event={type:'text_delta',stream:'output',tag:'agent_message_chunk',text:part};
        text += part;
        addTrace(trace,event);sink.push(event);
      };
      for await (const event of turn.events) {
        // Let disk callbacks/cancellation run during an already-buffered ACP burst;
        // do not wait for persistence and relocate the backlog into ACPX.
        if (++collected % 64 === 0) await new Promise(resolve => setImmediate(resolve));
        checkActive();
        if (event.type === 'error') throw queueFailure(event) ?? failure(event.code ?? 'TURN_FAILED', event.message);
        if (event.type !== 'text_delta') { addTrace(trace,event); sink.push(event); continue; }
        if (event.stream !== 'output' || event.tag !== 'agent_message_chunk') continue;
        if (typeof event.text !== 'string') throw failure('INVALID_EVENT', 'Malformed assistant text event');
        // Check visibility before buffering. Never pre-redact just the first
        // part of a credential: the stream needs the original token boundary.
        if (!sanitizeEvent({...event,text:''})) continue;
        rawBytes += Buffer.byteLength(event.text);
        if (rawBytes > OUTPUT_LIMIT) throw failure('OUTPUT_LIMIT','Assistant output exceeded 16 MiB');
        publish(stream.push(event.text));
      }
      checkActive();
      publish(stream.finish());
    };
    const [terminal] = await Promise.all([turn.result, collect()]);
    const refusal = a.backend==='codex' && terminal.status==='completed' && terminal.stopReason==='end_turn'
      ? codexRefusal(text,before.models?.currentModelId) : undefined;
    const terminalEvent = { type: 'turn_result', status: refusal ? 'failed' : terminal.status, stopReason: refusal?.code ?? terminal.stopReason, backendReported: true };
    addTrace(trace, terminalEvent);
    sink.push(terminalEvent);
    checkActive();
    if (terminal.status !== 'completed' || terminal.stopReason !== 'end_turn') {
      throw queueFailure(terminal.error) ?? failure(terminal.error?.code ?? 'TURN_INCOMPLETE', terminal.error?.message ?? 'Shared turn did not complete normally', {
        status: terminal.status, stopReason: terminal.stopReason, detailCode: terminal.error?.detailCode,
      });
    }
    const after = await runtime.getStatus({ handle });
    checkActive();
    assertIdentity(after, record, a.cwd, true, !expected && !dependencies.strictInitialIdentity && canInitializeFirstTurn(record));
    assertConfiguration(after, record);
    assertBoundSelection(expected, record, after);
    if (refusal) { confirmedRefusal=refusal; throw refusal; }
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
  catch (error) { primaryError = queueFailure(error) ?? error; }
  finally {
    finished = true;
    (dependencies.clearTimeout ?? clearTimeout)(timer);
    a.signal?.removeEventListener('abort', abortHandler);
    if (primaryError && turn && primaryError!==confirmedRefusal) {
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
    delete error.details.confirmedBackendRejection;
    if (error===confirmedRefusal && !cleanupErrors.length) error.details.confirmedBackendRejection=true;
    throw error;
  }
  return { ...result, ...eventDelivery };
}
