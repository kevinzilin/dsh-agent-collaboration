import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, unlink, writeFile, rename } from 'node:fs/promises';
import { normalizeConfigurationFailure } from './configuration-error.mjs';
import { acpxApprovals, validateApprovalMode } from './approval-mode.mjs';
import { projectEvent, publicSelection } from '../../integrations/collab-core/projection.mjs';
import { turnCause } from '../../integrations/collab-core/error-codes.mjs';
import { createStreamRedactor, redactText } from '../../integrations/collab-core/stream-redaction.mjs';
import { permissionFailure } from './permission-evidence.mjs';
import { selectionOption } from '../../integrations/collaboration-mcp-core/session-options.mjs';
import { loadRuntimeDependency } from '../../integrations/collaboration-mcp-core/runtime-module.mjs';
import { privateOrigin } from '../../integrations/acpx/public-update.mjs';
import { codexTaskText } from '../../integrations/acpx/codex-mode.mjs';
import { diagnose, processDiagnostics } from '../../integrations/collab-core/diagnostic.mjs';
import { loadOwnedTurnRuntime } from '../../integrations/acpx/owned-turn-runtime.mjs';

import { resolveAcpxConfigurePaths } from '../../integrations/acpx/runtime-paths.mjs';
// Resolved lazily from this release's dependencies or an explicit package path.
const CLEANUP_MS = 5000;
const SELECTION_DRAIN_MS = 250;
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
  validateApprovalMode(a.permissions);
  if (!Array.isArray(a.argv) || !a.argv.length || !a.argv.every(v => typeof v === 'string' && !v.includes('\0')) || !nonempty(a.argv[0])) throw failure('INVALID_INPUT', 'Resolved CLI launch argv required');
  const r = a.record;
  if (!r || r.schema !== 'acpx.session.v1' || !nonempty(r.acpxRecordId) || !nonempty(r.acpSessionId)) throw failure('INVALID_INPUT', 'Full existing CLI session record required');
  if (r.closed || r.name !== a.session || !sameCwd(r.cwd, a.cwd)) throw failure('SESSION_MISMATCH', 'Expected an open session in this exact cwd');
  if (r.agentArgv && JSON.stringify(r.agentArgv) !== JSON.stringify(a.argv)) throw failure('SESSION_MISMATCH', 'Session launch argv differs from resolved CLI configuration');
  if (a.signal !== undefined && (typeof a.signal.addEventListener !== 'function' || typeof a.signal.aborted !== 'boolean')) throw failure('INVALID_INPUT', 'signal must be an AbortSignal');
  if (a.onEvent !== undefined && typeof a.onEvent !== 'function') throw failure('INVALID_INPUT', 'onEvent must be a function');
  if (a.onEvents !== undefined && typeof a.onEvents !== 'function') throw failure('INVALID_INPUT', 'onEvents must be a function');
  if (a.onSelection !== undefined && typeof a.onSelection !== 'function') throw failure('INVALID_INPUT', 'onSelection must be a function');
}
// The inspected 0.23 CLI setter reconnects with allow-new. Use its engine's
// explicit strictResume seam instead. These pinned exports fail closed on upgrade.
export async function loadConfigureRuntime(preparedEngine) {
  const { engineUrl, storageUrl, locksUrl } = resolveAcpxConfigurePaths();
  const [engine, storage, locks] = await Promise.all([
    loadRuntimeDependency(preparedEngine ?? loadOwnedTurnRuntime(new URL('./runtime.js',engineUrl)),
      ['J','sessionOptionsFromRecord','connectAndLoadSession','R','q','j','O','et','$']),
    loadRuntimeDependency(import(storageUrl), ['vt','R','B','J','gt','T']),
    loadRuntimeDependency(import(locksUrl), ['acquireFileLock']),
  ]);
  const lockPathFor=record=>storage.vt(record.acpxRecordId);
  return {
    createClient:(a,record)=>new engine.J({...processDiagnostics(a),agentCommand:record.agentCommand,agentArgv:a.argv,cwd:a.cwd,...acpxApprovals(a),
      authPolicy:a.cliConfig?.authPolicy,sessionOptions:engine.sessionOptionsFromRecord(record)}),
    connectAndLoadSession:engine.connectAndLoadSession, applyLifecycleSnapshot:engine.R,
    advertisedModelState: engine.q,
    applyModelSelection: engine.j, applyConfigOptionSelection: engine.O,
    resolveRequestedModelId: engine.et, resolveRequestedConfigOption: engine.$,
    readRecord: storage.R, writeRecord: storage.B,
    readTail: record => new storage.J(record).readTail(),
    async verifyRetiredTurn(record, tail, signal, expected = 'end_turn') {
      // Re-read only the last event into the page. An anchored but empty or
      // mismatched log is not evidence that THIS request finished.
      const page = await new storage.J(record).read(signal, {after:tail.sequence-1,maxBytes:65536});
      const [last] = page.events;
      return page.events.length===1 && page.sequence===tail.sequence && page.messageSequence===record.lastSeq && page.activeAnchored &&
        !page.activePartial && page.requestId===null && last.type==='turn_result' &&
        last.requestId===record.lastRequestId && last.result?.stopReason===expected &&
        ((last.result?.status==='completed' && last.result.stopReason==='end_turn') ||
         (last.result?.status==='cancelled' && last.result.stopReason==='cancelled'));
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
      }).catch(()=>{throw failure('SESSION_LOCKED','Native turn ownership is busy or unverified');});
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
export function assertConfigIdentity(snapshot, expected, closed=false) {
  if (!snapshot || snapshot.schema!=='acpx.session.v1' || !!snapshot.closed!==closed ||
      snapshot.acpxRecordId!==expected.acpxRecordId || snapshot.acpSessionId!==expected.acpSessionId ||
      snapshot.agentSessionId!==expected.agentSessionId || snapshot.name!==expected.name ||
      !sameCwd(snapshot.cwd,expected.cwd) || JSON.stringify(snapshot.agentArgv)!==JSON.stringify(expected.agentArgv)) {
    throw failure('SESSION_MISMATCH','Session identity changed during configure; no replacement is allowed');
  }
}
// ACPX replays both preference stores independently. The native mode is a
// per-turn grant. Strip it before reconnect, leaving model and effort intact.
export function clearCodexModePreference(record) {
  const state=record.acpx;
  if(!state)return;
  delete state.desired_mode_id;
  if(state.desired_config_options){
    delete state.desired_config_options.mode;
    if(!Object.keys(state.desired_config_options).length)delete state.desired_config_options;
  }
}

export function startupFailure(error,signal) {
  const code=signal?.aborted?'ABORTED':[error?.detailCode,error?.code].find(c=>
    ['TIMEOUT','AGENT_SPAWN_ENOENT','AUTH_REQUIRED','ABORTED'].includes(c))??'AGENT_STARTUP_FAILED';
  return Object.assign(failure(code,'Native session was not invoked'),{beforeLaunch:true});
}
export async function connectBoundSession({api,client,record,expected,authority,timeoutMs,replacingConfigOption,beforeSession}) {
  const loaded=await api.connectAndLoadSession({client,record,authority,timeoutMs,replacingConfigOption,beforeSession,
    strictResume:true,resumePolicy:'same-session-only'});
  assertConfigIdentity(record,expected);
  if(loaded.sessionId!==expected.acpSessionId || loaded.agentSessionId!==expected.agentSessionId)
    throw failure('SESSION_MISMATCH','The agent resumed a different session');
  return loaded;
}

// Configuration and prompts own the same close-and-save boundary. ACPX's
// withConnectedSession suppresses final write errors, so do this under our
// guards using the last durable record, never a stale pre-prompt conversation.
export async function settleClient({runtime,client,controls,api,record,expected,task}) {
  let stage='close';
  try {
    await runtime?.settled();
    if(client)await client.close();
    await Promise.allSettled([...controls]);
    if(!client)return;
    const snapshot=client.getAgentLifecycleSnapshot();
    if(snapshot?.running!==false || client.hasActivePrompt() || client.hasUnresolvedPrompt())
      throw failure('CLEANUP_FAILED','Native process exit is unconfirmed');
    // A connection attempt without a published mutation owns no prior turn.
    if(!record)return;
    stage='checkpoint.read';
    const current=await api.readRecord(record.acpxRecordId);
    if(!current && !expected)return;
    assertConfigIdentity(current,expected??record);
    api.applyLifecycleSnapshot(current,snapshot);
    stage='checkpoint.write';
    await api.writeRecord(current);
    stage='checkpoint.verify';
    const saved=runtime?.terminal
      ? (await readSettledSession(api,current,runtime.terminal)).record
      : await api.readRecord(current.acpxRecordId);
    assertConfigIdentity(saved,current);
    if(saved.pid!=null || (runtime?.terminal && saved.lastRequestId!==runtime.terminal.requestId) ||
        ['lastAgentExitCode','lastAgentExitSignal','lastAgentExitAt','lastAgentDisconnectReason',
        'lastRequestId','lastSeq','lastPromptAt'].some(key=>(saved[key]??null)!==(current[key]??null)))
      throw failure('CLEANUP_FAILED','Native retirement checkpoint was not persisted');
    diagnose(task,'checkpoint.verified');
    return saved;
  } catch(error) { diagnose(task,stage,{},error); throw error; }
}

// Both callers hold the native turn guard and queue lease guard. Check the
// same terminal event even when the previous process exited without a signal.
export async function readSettledSession(api, expected, prior, signal, ownerState) {
  const unknown=()=>failure('SESSION_OUTCOME_UNKNOWN','Previous native turn cannot be verified');
  const record=await api.readRecord(expected.acpxRecordId).catch(()=>{throw unknown();});
  assertConfigIdentity(record,expected);
  const retired=record.lastAgentExitSignal==='SIGTERM';
  if(ownerState!==undefined && ownerState!==(retired?'retired':'idle'))
    throw failure('SESSION_STATUS_UNKNOWN','Previous session owner is not confirmed idle');
  if(record.pid!=null ||
     (retired ? record.lastAgentExitCode!=null || record.lastAgentDisconnectReason!=='process_exit' ||
       !(Date.parse(record.lastAgentExitAt)>=Date.parse(record.lastPromptAt))
       : record.lastAgentExitSignal!=null || (record.lastAgentExitCode??0)!==0) ||
     ['lastRequestId','lastSeq','lastPromptAt','lastAgentExitAt','lastAgentExitSignal'].some(k=>record[k]!==expected[k]))throw unknown();
  const cancelledRequestId=record.lastRequestId===prior?.cancelledRequestId ? record.lastRequestId : undefined;
  try {
    const tail=await api.readTail(record);
    if(!tail || tail.requestId!==null || tail.activePartial)throw unknown();
    if(record.lastRequestId==null){
      if(retired || record.lastPromptAt!=null || record.lastSeq!==0 || tail.sequence!==0 || tail.activeAnchored || tail.activeSize!==0 ||
         (!record.importedFrom && record.messages?.length))throw unknown();
    } else if(!nonempty(record.lastRequestId) || !record.messages?.length || !tail.activeAnchored ||
        !Number.isSafeInteger(tail.sequence) || tail.sequence<1 || tail.messageSequence!==record.lastSeq ||
        !await api.verifyRetiredTurn(record,tail,signal,cancelledRequestId?'cancelled':'end_turn'))throw unknown();
  } catch {
    if(signal?.aborted)throw failure('ABORTED','Session verification aborted');
    throw unknown();
  }
  return {record,cancelledRequestId};
}
// codex-acp returns the full option list. Never treat acpx's fallback to
// the requested value in applyModelSelection as acknowledgement by Codex.
export function confirmCodexOption(response, id, value) {
  const options=response?.configOptions;
  const matches=Array.isArray(options) ? options.filter(o=>o?.id===id) : [];
  if(matches.length!==1 || matches[0].currentValue!==value)
    throw failure('CONFIGURATION_MISMATCH','Codex did not confirm the requested session option');
}
// Antigravity exposes these exact native IDs. ACP categories are optional, but
// an alias, duplicate or conflicting category is not a second source of truth.
function antigravityOption(options, id) {
  if (!Array.isArray(options)) throw failure('CONFIGURATION_MISMATCH','Missing Antigravity options');
  const matches=options.filter(o=>o?.id===id || o?.category===id);
  const [option]=matches;
  if (matches.length>1 || (option && (option.id!==id || (option.category!==undefined && option.category!==id) || !nonempty(option.currentValue))))
    throw failure('CONFIGURATION_MISMATCH','Ambiguous Antigravity session option');
  return option;
}
export function antigravitySelection(state, expected={}) {
  const options=state?.config_options;
  const model=antigravityOption(options,'model')?.currentValue;
  const reasoningEffort=antigravityOption(options,'thought_level')?.currentValue;
  const desired=state.desired_config_options;
  if (!model || state.current_model_id!==model || desired?.reasoning_effort!==undefined ||
      options.some(o=>o?.id==='reasoning_effort') ||
      [expected.model,state.session_options?.model,desired?.model].some(v=>v!==undefined && v!==model) ||
      [expected.reasoningEffort,desired?.thought_level].some(v=>v!==undefined && v!==reasoningEffort))
    throw failure('CONFIGURATION_MISMATCH','Antigravity did not confirm the selected model and effort');
  return {model,reasoningEffort};
}
export function confirmAntigravityPersistence(state, selected, request) {
  if (!selected || (request.model!==undefined && state?.session_options?.model!==request.model) ||
      (request.reasoningEffort!==undefined && state?.desired_config_options?.thought_level!==request.reasoningEffort))
    throw failure('CONFIGURATION_MISMATCH','Antigravity session preferences were not saved');
  antigravitySelection(state,selected);
}
// Run on the already owned client, both at creation and after strict resume.
// Re-read the effort catalog *after* switching model: it is model-specific.
export async function configureAntigravity({api,client,record,request,authority,control,setPhase,acknowledged}) {
  let selected={model:request.model??record.acpx?.current_model_id};
  const preserve=request.reasoningEffort===undefined ? record.acpx?.desired_config_options?.thought_level : undefined;
  for (const [key,value] of [['model',request.model],['thought_level',request.reasoningEffort]]) {
    if (value===undefined) continue;
    authority.assertActive();
    const isModel=key==='model';
    setPhase(isModel?'configure_model':'configure_effort');
    const option=antigravityOption(record.acpx?.config_options,key);
    const models=api.advertisedModelState(record.acpx);
    if (models?.configId!=='model' || (!isModel && models.currentModelId!==selected.model))
      throw failure('CONFIGURATION_MISMATCH','Antigravity did not advertise the expected model control');
    const choices=option?.options;
    if (option?.type!=='select' || !Array.isArray(choices) || !choices.some(entry=>Array.isArray(entry?.options)
        ? entry.options.some(choice=>choice?.value===value) : entry?.value===value))
      throw failure(isModel?'ACP_MODEL_UNSUPPORTED':'CONFIGURATION_MISMATCH','Antigravity did not advertise the requested option');
    const response=await control(()=>isModel
      ? client.setSessionModel(record.acpSessionId,value,models,authority)
      : client.setSessionConfigOption(record.acpSessionId,key,value,models,authority));
    setPhase('verify');
    authority.assertActive();
    // Never let ACPX's optimistic cache fill in an absent acknowledgement.
    const expected={model:selected.model,reasoningEffort:isModel?preserve:value};
    const options=response?.configOptions;
    selected=antigravitySelection({config_options:options,
      current_model_id:response?.models?.currentModelId??antigravityOption(options,'model')?.currentValue},expected);
    record.acpx=isModel ? api.applyModelSelection(record.acpx,value,response,value)
      : api.applyConfigOptionSelection(record.acpx,key,value,response,'model',value);
    antigravitySelection(record.acpx,selected);
    setPhase('persist');
    await api.writeRecord(record);
    acknowledged.push(isModel?'model':'reasoning_effort');
  }
  return selected;
}
// A partial control must preserve the *previous* other choice. Never
// derive that expectation from the connection after replay or a setter.
export function selectionFor(record,request={}) {
  const state=record.acpx;
  return {
    model:request.model??state?.session_options?.model??state?.current_model_id,
    reasoningEffort:request.reasoningEffort??state?.desired_config_options?.reasoning_effort??
      state?.config_options?.find(o=>o.category==='thought_level'||o.id==='reasoning_effort')?.currentValue,
  };
}
export function confirmCodexPersistence(record, requested) {
  const state=record.acpx;
  for(const [key,category,id,values] of [
    ['model','model','model',[state?.current_model_id,state?.session_options?.model]],
    ['reasoningEffort','thought_level','reasoning_effort',[state?.desired_config_options?.reasoning_effort]],
  ]){
    const options=(state?.config_options??[]).filter(o=>o.category===category||o.id===id);
    const value=key==='model'?state?.current_model_id:options[0]?.currentValue;
    if(options.length>1 || options.some(o=>o.currentValue!==value) ||
       [...values,requested[key]].some(v=>v!==undefined && v!==value))
      throw failure('CONFIGURATION_MISMATCH','Saved selection differs from confirmed configuration; no prompt sent');
  }
}
// Both first-turn selection and explicit reconfiguration require the same
// native acknowledgement before committing each setting to the record.
export async function configureCodex({api,client,record,request,expected=selectionFor(record,request),authority,control,setPhase,acknowledged}) {
  const {acpSessionId:sessionId,agentCommand}=record;
  const {model,reasoningEffort}=request;
  if(model!==undefined) {
    setPhase('configure_model');authority.assertActive();
    const models=api.advertisedModelState(record.acpx);
    const resolved=api.resolveRequestedModelId({requestedModel:model,models,agentCommand});
    const response=await control(()=>client.setSessionModel(sessionId,model,models,authority));
    setPhase('verify');
    confirmCodexOption(response,models?.configId??'model',model);
    if(reasoningEffort===undefined && expected.reasoningEffort!==undefined)
      confirmCodexOption(response,'reasoning_effort',expected.reasoningEffort);
    record.acpx=api.applyModelSelection(record.acpx,model,response,resolved);
    authority.assertActive();confirmCodexPersistence(record,{model});
    setPhase('persist');await api.writeRecord(record);acknowledged.push('model');
  }
  if(reasoningEffort!==undefined) {
    setPhase('configure_effort');authority.assertActive();
    const key='reasoning_effort',models=api.advertisedModelState(record.acpx);
    const {modelConfigId,resolvedValue}=api.resolveRequestedConfigOption({configId:key,value:reasoningEffort,models,agentCommand});
    const response=await control(()=>client.setSessionConfigOption(sessionId,key,reasoningEffort,models,authority));
    setPhase('verify');
    confirmCodexOption(response,key,reasoningEffort);
    if(expected.model!==undefined)confirmCodexOption(response,modelConfigId??'model',expected.model);
    record.acpx=api.applyConfigOptionSelection(record.acpx,key,reasoningEffort,response,modelConfigId,resolvedValue);
    authority.assertActive();confirmCodexPersistence(record,expected);
    setPhase('persist');await api.writeRecord(record);acknowledged.push('reasoning_effort');
  }
}
/** No prompt, ensure, replacement session or retry. Caller holds shared session lock. */
export async function strictConfigure(a, dependencies={}) {
  validate({...a,prompt:'configuration control'});
  const antigravity=a.backend==='antigravity';
  if(a.model===undefined && a.reasoning_effort===undefined)throw failure('INVALID_INPUT','Provide model or reasoning_effort');
  if(typeof a.checkIdle!=='function')throw failure('INVALID_INPUT','Known idle verifier required');
  const check=()=>{if(a.signal?.aborted)throw failure('ABORTED','Configuration aborted');};
  check();
  const api=dependencies.api ?? await loadConfigureRuntime();
  check();
  const release=await api.acquire(a.record,a.signal);
  let mutationStarted=false, acknowledged=[], phase='verify', releaseLease, cancelledRequestId, cleanupFailed=false;
  try {
    const prior=await api.readConfigState(a.record);
    if(antigravity && prior?.firstTurnRejected===true)
      throw failure('CONFIGURATION_FAILED','The rejected empty Antigravity session cannot be replaced');
    if(prior?.state==='failed' && prior.firstTurnRejected===true)
      throw failure('CONFIGURATION_FAILED','The empty first turn was rejected. Send a new request with an explicitly corrected selection in the original session.');
    if(prior && !['confirmed','failed'].includes(prior.state))throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Previous configuration outcome is unknown; inspect without retrying');
    check();
    releaseLease=await api.guardAbsentOwner(a.record,a.signal);
    check(); const ownerState=await a.checkIdle(); check();
    const settled=await readSettledSession(api,a.record,prior,a.signal,ownerState);
    const {record}=settled;
    cancelledRequestId=settled.cancelledRequestId;
    if(!antigravity)clearCodexModePreference(record);
    check();
    const authority={signal:a.signal,assertActive:check};
    const request={model:a.model,reasoning_effort:a.reasoning_effort};
    const selectionRequest={model:a.model,reasoningEffort:a.reasoning_effort};
    const expectedSelection=selectionFor(record,selectionRequest);
    let selected, confirmed;
    if (antigravity) antigravitySelection(record.acpx);
    phase='resume';
    const timeoutMs=(a.timeout??180)*1000;
    const controls=new Set();
    const control=task=>bounded(()=>{
      const pending=task();
      controls.add(pending);
      return pending.finally(()=>controls.delete(pending));
    },dependencies.controlTimeoutMs??timeoutMs,'Configuration control');
    const client=api.createClient(a,record);
    const current=structuredClone(record);
    try {
      await connectBoundSession({api,client,record:current,expected:a.record,authority,timeoutMs,
        beforeSession:async()=>{
          check();
          phase='persist';
          await api.writeConfigState(record,{state:'pending',requested:request});
          mutationStarted=true;
          phase='resume';
          check();
        },
        replacingConfigOption:{key:a.model!==undefined?'model':antigravity?'thought_level':'reasoning_effort'}});
      check();
      current.lastUsedAt=new Date().toISOString();
      current.protocolVersion=client.initializeResult?.protocolVersion;
      current.agentCapabilities=client.initializeResult?.agentCapabilities;
      if(a.model===undefined && current.acpx?.current_model_id!==record.acpx.current_model_id)
        throw failure('CONFIGURATION_MISMATCH','Model changed during resume');
      const configure=antigravity?configureAntigravity:configureCodex;
      selected=await configure({api,client,record:current,authority,control,acknowledged,
        request:selectionRequest,expected:expectedSelection,setPhase:value=>{phase=value;}});
    } finally {
      try {confirmed=await settleClient({client,controls,api,record:mutationStarted && record,expected:a.record});}
      catch(error){cleanupFailed=true;phase='persist';throw error;}
    }
    phase='verify';check();
    cleanupFailed=true;
    if(antigravity)confirmAntigravityPersistence(confirmed.acpx,selected,selectionRequest);
    else confirmCodexPersistence(confirmed,expectedSelection);
    phase='persist';await api.writeConfigState(record,{state:'confirmed',requested:request,...(cancelledRequestId&&{cancelledRequestId})});
    cleanupFailed=false;
    return confirmed;
  } catch(error) {
    if(cleanupFailed && !mutationStarted)throw failure('CLEANUP_FAILED','Native cleanup is unconfirmed');
    if(!mutationStarted && (phase==='resume'||error?.code==='ABORTED'))throw startupFailure(error,a.signal);
    if(mutationStarted) {
      // Any uncertain transport, identity, persistence or timeout stays blocked.
      // A definitive native invalid-parameter response may be corrected explicitly.
      const controlling=phase==='configure_model'||phase==='configure_effort';
      const invalidParam=error?.code===-32602 || error?.acp?.code===-32602;
      const known=controlling && (invalidParam || ['ACP_MODEL_UNSUPPORTED','REQUESTED_MODEL_UNSUPPORTED'].includes(error?.code));
      const details=normalizeConfigurationFailure(known && invalidParam ? {code:-32602} : error,phase,acknowledged);
      await api.writeConfigState(a.record,{state:known?'failed':'unknown',...details,...(cancelledRequestId&&{cancelledRequestId})}).catch(()=>{});
      throw failure(known?'CONFIGURATION_FAILED':'CONFIGURATION_OUTCOME_UNKNOWN',
        known?'Configuration rejected; explicitly configure before sending':'Configuration outcome is unknown; inspect before sending or reconfiguring',
        details);
    }
    throw error;
  } finally {
    if(!cleanupFailed)try { await releaseLease?.(); } finally { await release(); }
  }
}
export async function assertConfigurationReady(record, api) {
  const state=await api.readConfigState(record);
  if(state?.state==='failed' && state.recordId===record.acpxRecordId && state.nativeSessionId===record.acpSessionId)
    throw failure('CONFIGURATION_FAILED','Configuration was rejected; explicitly correct it before sending');
  if(state && (state.state!=='confirmed' || state.recordId!==record.acpxRecordId || state.nativeSessionId!==record.acpSessionId))
    throw failure('CONFIGURATION_OUTCOME_UNKNOWN','Previous configuration is incomplete or unknown; inspect before sending');
  return state;
}
function assertIdentity(value, record, cwd) {
  if (!value || value.acpxRecordId !== record.acpxRecordId || !nonempty(value.backendSessionId) ||
      value.backendSessionId !== record.acpSessionId ||
      value.agentSessionId !== record.agentSessionId ||
      !sameCwd(value.details?.cwd, cwd) || value.details?.closed) {
    throw failure('SESSION_MISMATCH', 'Existing record/native session identity changed; no replacement is allowed');
  }
}
// A public projection, not a raw transport dump. Tool text is intentionally NOT
// copied: ACPX derives it from rawInput/rawOutput. Unknown event types fail closed.
export function sanitizeEvent(event) {
  if (!event || typeof event !== 'object' || privateOrigin(event)) return null;
  if (event.type === 'text_delta') {
    if (event.stream !== 'output' || event.tag !== 'agent_message_chunk' || typeof event.text !== 'string') return null;
    return { type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: redactPublicText(event.text) };
  }
  const allowedFields = {
    tool_call: ['tag', 'status', 'toolCallId', 'kind'],
    tool_call_update: ['tag', 'status', 'toolCallId', 'kind'],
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
function createEventSink(onEvent, onEvents, timeoutMs = 7500, finishMs = 30000) {
  const queue = [];
  const maxCount = 16384, maxBytes = 8 * 1024 * 1024;
  let queuedBytes = 0, admitted = 0, worker = null, closed = false, disabled = false;
  let droppedEvents = 0, uncertain = false, reason;
  // First delivery is immediate. Coalesce sparse subsequent callbacks without
  // ever waiting for the producer to fill a whole batch. A slow acknowledgement
  // increases the next window, not the number of concurrent writes or retries.
  let windowMs = 0, wakeBatch;
  const ready = () => closed || disabled || queue.length >= 256 || queuedBytes >= 256 * 1024;
  function waitForBatch() {
    return new Promise(resolve => {
      const wake = () => { clearTimeout(timer); wakeBatch = undefined; resolve(); };
      const timer = setTimeout(wake,windowMs);
      wakeBatch = wake;
    });
  }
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
      if (onEvents && windowMs && !ready()) await waitForBatch();
      if (disabled) break;
      const batch = [];
      let size = 0;
      while (queue.length && batch.length < (onEvents ? 256 : 1)) {
        const next = queue[0];
        if (batch.length && size + next.size > 256 * 1024) break;
        queue.shift(); batch.push(next.event); size += next.size;
      }
      try {
        const began = performance.now();
        // Await the original promise once. In particular, don't submit a copy
        // at the old 1s threshold: a delayed fsync may already have committed.
        await bounded(() => onEvents ? onEvents(batch) : onEvent(batch[0]), timeoutMs, 'Public event sink');
        const elapsed = performance.now() - began;
        windowMs = elapsed >= 1000 ? 120 : Math.max(35, Math.floor(windowMs / 2));
      }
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
      if (wakeBatch && ready()) wakeBatch();
      startDrain();
    },
    async finish(signal) {
      closed = true;
      wakeBatch?.();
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
function assertBoundSelection(backend, expected, record, status) {
  if (!expected) return;
  if ((expected.recordId!==undefined && expected.recordId!==record.acpxRecordId) ||
      (expected.nativeSessionId!==undefined && expected.nativeSessionId!==record.acpSessionId) ||
      (expected.agentSessionId!==undefined && expected.agentSessionId!==record.agentSessionId))
    throw failure('SESSION_MISMATCH','Configured native session no longer matches the selected record');
  const options = status ? status.details?.configOptions : record.acpx?.config_options;
  const model = status ? status.models?.currentModelId : record.acpx?.current_model_id;
  if (backend==='antigravity') {
    antigravitySelection({...record.acpx,current_model_id:model,config_options:options},expected);
    return;
  }
  const saved = record.acpx?.session_options?.model;
  if (expected.model!==undefined && (model!==expected.model || (saved!==undefined && saved!==expected.model) ||
      options?.some(o=>o.category==='model' && o.currentValue!==expected.model)))
    throw failure('CONFIGURATION_MISMATCH','Selected model changed before or during the turn');
  if (expected.reasoningEffort!==undefined && !options?.some(o=>o.category==='thought_level' && o.currentValue===expected.reasoningEffort))
    throw failure('CONFIGURATION_MISMATCH','Selected effort changed before or during the turn');
}
export function assertSavedOptions(currentModel, current=[], record) {
  const state = record.acpx ?? {};
  const model = state.current_model_id;
  if (model && currentModel !== model) throw failure('CONFIGURATION_MISMATCH', 'Saved model changed; configure explicitly before sending');
  const expected = new Map((state.config_options ?? [])
    .filter(o => ['model', 'thought_level'].includes(o.category??o.id))
    .map(o => [o.id, o.currentValue]));
  for (const [key, value] of Object.entries(state.desired_config_options ?? {})) expected.set(key, value);
  for (const [id, value] of expected) {
    if (!current.some(o => o.id === id && o.currentValue === value)) throw failure('CONFIGURATION_MISMATCH', `Saved option ${id} is not confirmed`);
  }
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
 * The scope owner handles proven-empty first-turn corrections before dispatch.
 * A native ID change during a turn is never a successful continuation.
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
 * larger bounded event allowed). A callback over 1s is slow, not lost; hard
 * stall=7.5s (includes the 5s store lock window). Final drain=30s, shortened to
 * 2s on cancellation. eventWarning/eventGap explicitly mark incomplete delivery;
 * null droppedEvents means in-flight delivery is uncertain, not a known loss.
 * A timed-out callback cannot be stopped and may finish later. This is NOT ACP
 * transport backpressure: ACPX's synchronous producer queue has no bounded API.
 * The lifecycle supplies the already loaded and verified connection, with
 * ownership of both native guards. This helper cannot connect or start a queue.
 */
export async function sharedSend(a, dependencies = {}) {
  validate(a);
  const record = structuredClone(a.record);
  const expected = structuredClone(dependencies.expectedSelection ?? a.executionConfig);
  assertBoundSelection(a.backend, expected, record);
  if (a.signal?.aborted) throw failure('ABORTED', 'Send aborted before admission');
  const {runtime}=dependencies;
  if(!runtime)throw failure('SESSION_MISMATCH','Sending requires the verified native connection');
  // Observation deadlines belong to the caller. Only an explicitly requested
  // execution budget is allowed to reach ACPX or cancel this turn.
  const timeoutMs = a.executionTimeout === undefined ? undefined : a.executionTimeout * 1000;
  let turn, timer, abortHandler, interrupted, primaryError, result, text = '', bytes = 0, finished = false, confirmedRefusal;
  let selectionRead, liveSelection, finalSelection;
  const trace = createTrace();
  const sink = createEventSink(a.onEvent, a.onEvents, dependencies.sinkTimeoutMs, dependencies.sinkFinishMs);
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
    const checkedSelection = status => {
      assertIdentity(status, record, a.cwd);
      const model = status.models?.currentModelId, configOptions = status.details?.configOptions;
      assertSavedOptions(model,configOptions,record);
      assertBoundSelection(a.backend, expected, record, status);
      return { model, configOptions, reportedSelection: publicSelection({
        model: model ?? selectionOption(status.details ?? {}, 'model')?.currentValue,
        reasoningEffort: selectionOption(status.details ?? {}, 'thought_level')?.currentValue,
      }) };
    };
    const before = checkedSelection(await runtime.getStatus());
    checkActive();
    const requestId = a.requestId ?? randomUUID();
    let toolFailed = false;
    turn = runtime.startTurn({ text: a.backend==='codex' ? codexTaskText(a.prompt) : a.prompt,
      requestId, timeoutMs, signal: a.signal });
    const observeSelection = async () => {
      liveSelection = before;
      if (liveSelection?.reportedSelection) await a.onSelection({ ...liveSelection.reportedSelection });
    };
    turn.promptStarted.then(() => {
      if (a.onSelection && !finished) selectionRead = observeSelection().catch(() => {});
    }, () => {}); // An unwritten prompt has no selection to observe.
    const collect = async () => {
      const stream = createStreamRedactor();
      const hiddenTools = new Set();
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
        if (event.type === 'error') throw failure(event.code ?? 'TURN_FAILED', event.message);
        if (event.type === 'tool_call' || event.type === 'tool_call_update') {
          // ACP updates may omit kind. Never let a later update turn a private
          // think call into public failure evidence. Count before trace eviction.
          if (hiddenTools.size >= 16384 || hiddenTools.has(event.toolCallId)) continue;
          if (!sanitizeEvent(event)) {
            if (typeof event.toolCallId === 'string' && event.toolCallId.length <= 160) hiddenTools.add(event.toolCallId);
            continue;
          }
          if (event.status === 'failed' && projectEvent(event)?.kind === 'tool.failed') toolFailed = true;
        }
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
      ? codexRefusal(text,before.model) : undefined;
    const terminalEvent = { type: 'turn_result', status: refusal ? 'failed' : terminal.status, stopReason: refusal?.code ?? terminal.stopReason, backendReported: true };
    addTrace(trace, terminalEvent);
    sink.push(terminalEvent);
    checkActive();
    // An execution-side stop requires a scoped prompt reply and durable
    // terminal record. Never infer it from a cancelled tool or a caller abort.
    if (terminal.status==='cancelled' && terminal.stopReason==='cancelled' && !a.signal?.aborted) {
      if(!terminal.confirmedCancellation)throw failure('TURN_INCOMPLETE','Unconfirmed execution-side cancellation');
      finalSelection = checkedSelection(await runtime.getStatus());
      checkActive();
      const denied=permissionFailure(terminal.permissionStats)==='PERMISSION_DENIED';
      const error={code:denied?'TURN_CANCELLED_AFTER_DENIAL':'TURN_CANCELLED'};
      const causeCode=turnCause(error.code,terminal.windowsCause);
      if(causeCode)error.details={causeCode};
      return {ok:false,status:'failed',error,text:'',stopReason:'cancelled',requestId,
        recordId:record.acpxRecordId,nativeSessionId:record.acpSessionId,...finishTrace(trace)};
    }
    if (terminal.status !== 'completed' || terminal.stopReason !== 'end_turn') {
      throw failure(terminal.error?.code ?? 'TURN_INCOMPLETE', terminal.error?.message ?? 'Shared turn did not complete normally', {
        status: terminal.status, stopReason: terminal.stopReason, detailCode: terminal.error?.detailCode,
      });
    }
    const after = await runtime.getStatus();
    checkActive();
    finalSelection = checkedSelection(after);
    if (refusal) {
      confirmedRefusal = refusal;
      throw refusal;
    }
    let taskFailure;
    if (!nonempty(text)) {
      taskFailure = permissionFailure(terminal.permissionStats);
      taskFailure ??= toolFailed ? 'TOOL_FAILED_NO_ANSWER' : 'EMPTY_RESPONSE';
    }
    return {
      ok: true, text: text.slice(-64000), truncated: text.length > 64000,
      ...(taskFailure ? { taskFailure } : {}),
      stopReason: terminal.stopReason, recordId: record.acpxRecordId,
      nativeSessionId: after.backendSessionId, agentSessionId: after.agentSessionId,
      requestId,
      configurationValidation: 'persisted-model-and-options',
      ...finishTrace(trace),
    };
  };
  try { result = await Promise.race([work(), deadline]); }
  catch (error) { primaryError = error; }
  finally {
    finished = true;
    (dependencies.clearTimeout ?? clearTimeout)(timer);
    a.signal?.removeEventListener('abort', abortHandler);
    if (primaryError && turn && primaryError!==confirmedRefusal) {
      try { await bounded(() => turn.cancel({ reason: primaryError.code ?? 'send_failed' }), CLEANUP_MS, 'Targeted turn cancellation'); }
      catch (error) { diagnose(a,'turn.cancel',{},error); cleanupErrors.push({ code: error.code, message: error.message }); }
    }
    // A disconnect can settle before the prompt checkpoint read. Only drain
    // work already started, never promptStarted itself or an unbounded callback.
    if (selectionRead && !finalSelection?.reportedSelection)
      await bounded(() => selectionRead, SELECTION_DRAIN_MS, 'Selection observation').catch(() => {});
    // Targeted cancellation must precede shutdown. The lifecycle keeps the
    // native guards until the actual prompt and client cleanup have settled.
    try { await bounded(() => runtime.shutdown(), CLEANUP_MS, 'Shared runtime shutdown'); }
    catch (error) { diagnose(a,'runtime.shutdown',{},error); cleanupErrors.push({ code: error.code, message: error.message }); }
    eventDelivery = await sink.finish(a.signal);
  }
  const selection = finalSelection ?? liveSelection;
  if (primaryError || cleanupErrors.length) {
    const error = primaryError ?? failure('CLEANUP_FAILED', 'Shared runtime cleanup failed');
    error.details = { ...error.details, recordId: record.acpxRecordId, nativeSessionId: record.acpSessionId,
      partialText: text.slice(-16000), ...finishTrace(trace), ...eventDelivery, ...(cleanupErrors.length ? { cleanupErrors } : {}) };
    delete error.details.confirmedBackendRejection;
    if (error===confirmedRefusal && !cleanupErrors.length) {
      error.details.confirmedBackendRejection=true;
      error.reportedSelection = selection?.reportedSelection;
    }
    throw error;
  }
  return { ...result, ...selection, ...eventDelivery };
}
