import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolve, join } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { acpxApprovals } from './approval-mode.mjs';
export { antigravitySelection, strictConfigure, confirmCodexPersistence, selectionFor } from './shared-send.mjs';
import { startupFailure, selectionFor, antigravitySelection, assertConfigIdentity, assertConfigurationReady, assertSavedOptions, readSettledSession, clearCodexModePreference,
  connectBoundSession, settleClient, configureCodex, confirmCodexPersistence,
  confirmAntigravityPersistence, configureAntigravity, confirmCodexOption, loadConfigureRuntime, sharedSend, strictConfigure } from './shared-send.mjs';
import { loadRuntimeDependency } from '../../integrations/collaboration-mcp-core/runtime-module.mjs';
import { isPrivateUpdate } from '../../integrations/acpx/public-update.mjs';
import { confirmCodexMode } from '../../integrations/acpx/codex-mode.mjs';
import { ownedPromptWindow } from './permission-evidence.mjs';
import { createWindowsEvidence } from './windows-evidence.mjs';
import { resolveAcpxPaths } from '../../integrations/acpx/runtime-paths.mjs';
import { turnCause } from '../../integrations/collab-core/error-codes.mjs';
import { normalizeConfigurationFailure } from './configuration-error.mjs';
import { diagnose, processDiagnostics } from '../../integrations/collab-core/diagnostic.mjs';
import { PINNED_ACPX_VERSION, loadOwnedTurnRuntime } from '../../integrations/acpx/owned-turn-runtime.mjs';

const fail=(code,message,details)=>Object.assign(new Error(message),{code,...(details?{details}:{})});
function check(signal) { if(signal?.aborted)throw fail('ABORTED','Configured first turn aborted'); }

function publicNativeEvent(message, evidence) {
  const u=message.params.update, hidden=isPrivateUpdate(message);
  evidence?.observe(message,hidden);
  // Inspect wire visibility before discarding metadata. Keep just an opaque
  // tool marker so a later kind-less update cannot reveal a hidden call.
  if (hidden) {
    if (['tool_call','tool_call_update'].includes(u?.sessionUpdate) && typeof u.toolCallId==='string')
      return {type:'tool_call',kind:'think',toolCallId:u.toolCallId};
    return null;
  }
  if(u?.sessionUpdate==='agent_message_chunk' && u.content?.type==='text')return {type:'text_delta',stream:'output',tag:'agent_message_chunk',text:u.content.text};
  if(['tool_call','tool_call_update'].includes(u?.sessionUpdate))return {type:'tool_call',tag:u.sessionUpdate,status:u.status,toolCallId:u.toolCallId,kind:u.kind};
  if(['current_mode_update','config_option_update','plan'].includes(u?.sessionUpdate))return {type:'status',tag:u.sessionUpdate};
  return null;
}
export function eventQueue() {
  let items=[],offset=0,bytes=0,wake,done=false,error;
  return {get error(){return error;},get retainedSlots(){return items.length;},push(v){if(v&&!error){const size=Buffer.byteLength(JSON.stringify(v));if(items.length-offset>=16384||bytes+size>8*1024*1024){error=fail('OUTPUT_LIMIT','Owned native event queue exceeded its bound');return;}items.push({v,size});bytes+=size;wake?.();wake=null;}},close(){done=true;wake?.();wake=null;},async *iterate(){while(!done||offset<items.length){if(offset<items.length){const item=items[offset];items[offset++]=undefined;bytes-=item.size;if(offset>=1024){items=items.slice(offset);offset=0;}yield item.v;if(offset===items.length){items=[];offset=0;}}else await new Promise(r=>{wake=r;});}}};
}
export async function strictFindExact(storage,scope) {
  let entries;
  try{entries=await readdir(storage.gt(),{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return;throw fail('SESSION_STATUS_UNKNOWN','Session catalog is unreadable');}
  const records=[];
  for(const entry of entries){
    if(!entry.name.endsWith('.json')||entry.name==='index.json'||entry.name.endsWith('.stream.lock.dsh-config.json'))continue;
    if(!entry.isFile())throw fail('SESSION_STATUS_UNKNOWN','Session catalog contains an unverified entry');
    let record;
    try{record=storage.H(JSON.parse(await readFile(join(storage.gt(),entry.name),'utf8')));}catch{throw fail('SESSION_STATUS_UNKNOWN','Session catalog contains an unreadable record');}
    if(!record||entry.name!==encodeURIComponent(record.acpxRecordId)+'.json')throw fail('SESSION_STATUS_UNKNOWN','Session catalog contains an invalid record');
    if([scope.agentCommand,storage.U(scope.agentCommand)].includes(record.agentCommand)&&record.cwd===scope.cwd&&record.name===scope.name)records.push(record);
  }
  if(records.length>1)throw fail('SESSION_STATUS_UNKNOWN','Multiple records occupy the exact session scope');
  return records[0];
}
export async function prepareTurnRuntime() {
  if(process.env.NODE_TEST_CONTEXT)throw fail('OFFLINE_TEST','Native turns in offline tests require an injected runtime');
  const RUNTIME_URL=resolveAcpxPaths().runtimeUrl;
  const engine=await loadRuntimeDependency(loadOwnedTurnRuntime(RUNTIME_URL));
  const api=await loadConfigureRuntime(engine);
  const [storage,registry]=await Promise.all([
    loadRuntimeDependency(import(new URL('./ipc-CyhxsuDZ.js',RUNTIME_URL)),['U','H']),
    loadRuntimeDependency(import(new URL('./agent-registry-CxpAF3nI.js',RUNTIME_URL)),['S']),
  ]);
  return {engine,api,normalizeArgv:registry.S,canonical:storage.U,
    findExact:scope=>strictFindExact(storage,scope),send:sharedSend};
}
const uncertain = () => fail('CONFIGURATION_OUTCOME_UNKNOWN','First-turn identity or settlement could not be proven; no retry is allowed');
const rejected = details => fail('CONFIGURATION_FAILED','The initial option was rejected before any prompt; explicitly send a corrected selection with a new request ID',details);
function rejectedOption(error,phase) {
  if(phase==='configure_mode' && error?.code==='CODEX_MODE_UNCONFIRMED')return error.code;
  if(!['configure_model','configure_effort'].includes(phase))return;
  if(error?.code===-32602 || error?.acp?.code===-32602)return -32602;
  if(phase==='configure_model' && ['ACP_MODEL_UNSUPPORTED','REQUESTED_MODEL_UNSUPPORTED'].includes(error?.code))return error.code;
}
async function proveEmpty(api,record,expected,argv) {
  assertConfigIdentity(record,expected);
  const tail=await api.readTail(record);
  if(record.schema!=='acpx.session.v1' || record.acpx?.session_origin!=='new' || record.importedFrom ||
     !record.acpSessionId || record.pid!=null || record.lastRequestId!=null || record.lastPromptAt!=null ||
     !Array.isArray(record.messages) || record.messages.length!==0 || record.lastSeq!==0 ||
     JSON.stringify(record.agentArgv)!==JSON.stringify(argv) || !tail || tail.requestId!==null ||
     tail.sequence!==0 || tail.activePartial!==false || tail.activeAnchored!==false || tail.activeSize!==0)throw uncertain();
}
async function validateCorrection(api,found,prior,a) {
  // A rejection is not a general empty-session migration permission. Both
  // durable witnesses must identify this never-prompted, fully cleaned record.
  const current=await api.readRecord(found.acpxRecordId);
  await proveEmpty(api,current,found,a.argv);
  const marker=await api.readConfigState(current);
  const {phase,causeCode,requested,requestId}=prior;
  const mode=phase==='configure_mode', field=phase==='configure_model'?'model':'reasoningEffort';
  const acknowledged=[];
  if(mode && requested?.model!==undefined)acknowledged.push('model');
  if(mode && requested?.reasoningEffort!==undefined)acknowledged.push('reasoning_effort');
  if(!requestId || rejectedOption({code:causeCode},phase)===undefined || (!mode && !requested?.[field]))throw uncertain();
  for(const witness of [prior,marker]) {
    if(witness?.state!=='failed' || witness.firstTurnRejected!==true ||
       witness.rejectedRecordId!==current.acpxRecordId || witness.rejectedNativeSessionId!==current.acpSessionId ||
       witness.rejectedAgentSessionId!==current.agentSessionId || witness.requestId!==requestId ||
       witness.phase!==phase || witness.causeCode!==causeCode || !isDeepStrictEqual(witness.acknowledged,acknowledged) ||
       !isDeepStrictEqual(witness.requested,requested))throw uncertain();
  }
  const fresh=a.requestId && a.requestId!==requestId, value=a.executionConfig?.[field];
  if(mode && !fresh)throw fail('CODEX_MODE_UNCONFIRMED','This first request was not sent. Verify permissions and use a new request ID.');
  if(!mode && (!fresh || value===undefined || value===requested[field]))
    throw rejected(normalizeConfigurationFailure({code:causeCode},phase,[]));
  return {previousNativeSessionId:current.acpSessionId,initializationReason:'explicit-first-turn-correction'};
}
async function bindCodexMode(a,record,client,authority,control,expected) {
  const response=await confirmCodexMode({permissions:a.permissions,signal:a.signal,
    setMode:value=>control(client.setSessionConfigOption(record.acpSessionId,'mode',value,undefined,authority))});
  // Codex returns the entire selection. A mode switch must not silently reset
  // a saved model or reasoning choice. Do not persist mode as a replay preference.
  const {model,reasoningEffort}=selectionFor(expected);
  if(model!==undefined)confirmCodexOption(response,'model',model);
  if(reasoningEffort!==undefined)confirmCodexOption(response,'reasoning_effort',reasoningEffort);
  confirmCodexPersistence(record,{model,reasoningEffort});
  const mode=response.configOptions.find(option=>option.id==='mode');
  record.acpx??={};
  record.acpx.current_mode_id=mode.currentValue;
  record.acpx.config_options=[...(record.acpx.config_options??[]).filter(o=>o.id!=='mode'),mode];
}

function confirmedRefusal(error,a,expected) {
  return ['MODEL_UNSUPPORTED','MODEL_AT_CAPACITY'].includes(error?.code) &&
    error.details?.confirmedBackendRejection===true && !error.details.cleanupErrors?.length &&
    !a.signal?.aborted && a.requestId && error.details.recordId===expected.acpxRecordId &&
    error.details.nativeSessionId===expected.acpSessionId;
}

// Only these fields on the exception and ACPX's normalized envelope are
// diagnostic. Native messages, arbitrary codes, causes and IDs stay private.
function nativeCodes(error) {
  const normalized=error?.normalizedOutputError;
  return [error?.detailCode,normalized?.detailCode,error?.code,error?.outputCode,normalized?.code];
}
const resumeCodes=new Set(['ABORTED','TIMEOUT','SESSION_LOCKED','SESSION_STATUS_UNKNOWN','SESSION_OUTCOME_UNKNOWN',
  'SESSION_MISMATCH','CONFIGURATION_FAILED','CONFIGURATION_MISMATCH','CONFIGURATION_OUTCOME_UNKNOWN',
  'CODEX_MODE_UNCONFIRMED','AGENT_DISCONNECTED','AGENT_STARTUP_FAILED','AGENT_SPAWN_ENOENT',
  'AUTH_REQUIRED','AUTHENTICATION_FAILED','SESSION_RESUME_REQUIRED','SESSION_ROLLOUT_MISSING']);
function resumeFailure(error) {
  const codes=nativeCodes(error);
  const replay=codes.find(code=>code==='SESSION_MODEL_REPLAY_FAILED'||code==='SESSION_CONFIG_OPTION_REPLAY_FAILED');
  if(replay)return fail('CONFIGURATION_OUTCOME_UNKNOWN','Saved configuration could not be restored. No prompt was sent.',
    normalizeConfigurationFailure({code:replay},'resume',[]));
  return fail(codes.find(code=>resumeCodes.has(code))??'SESSION_STATUS_UNKNOWN',
    'The existing session could not be verified. No prompt was sent.');
}

// Configuration has already been verified. Preserve execution evidence without
// treating an interrupted prompt or journal error as a rejected setting.
const interruptions=new Set(['TURN_INCOMPLETE','ABORTED','EXECUTION_TIMEOUT','AGENT_DISCONNECTED','CLEANUP_TIMEOUT','CLEANUP_FAILED']);
function unsettledTurn(error) {
  const codes=nativeCodes(error);
  const code=error?.details?.cleanupErrors?.length ? 'CLEANUP_FAILED' :
    codes.find(value=>interruptions.has(value))??'SESSION_OUTCOME_UNKNOWN';
  const details={};
  const cause=codes.find(value=>turnCause(code,value));
  if(cause)details.causeCode=cause;
  for(const key of ['recordId','nativeSessionId','partialText','traceAvailable','trace','summary','eventWarning','eventGap'])
    if(error?.details?.[key]!==undefined)details[key]=error.details[key];
  if(error?.details?.cleanupErrors?.length)details.cleanupErrors=error.details.cleanupErrors.map(e=>({code:normalizeConfigurationFailure(e,'persist',[]).causeCode,message:'Native cleanup was not confirmed'}));
  return fail(code,'Turn outcome is unconfirmed; inspect without retrying',details);
}

// A queue owner can reconnect after a disk-only identity check. Hold the
// original native turn and lease guards through load, dispatch and cleanup.
export async function resumeBoundTurn(a,binding,dependencies) {
  const d=dependencies??await prepareTurnRuntime();
  const {api,engine}=d, expected=a.record;
  let release,releaseLease,client,runtime,record,prior,stopped,turnFailure;
  const controls=new Set();
  const authority={signal:a.signal,assertActive:()=>check(a.signal)};
  const timeoutMs=(a.timeout??180)*1000;
  try {
    release=await api.acquire(expected,a.signal);
    releaseLease=await api.guardAbsentOwner(expected,a.signal);
    check(a.signal);
    prior=await assertConfigurationReady(expected,api);
    const {record:current}=await readSettledSession(api,expected,prior,a.signal);
    check(a.signal);
    if(a.backend==='codex')clearCodexModePreference(current);
    client=api.createClient(a,current);
    record=current;
    const loaded=await connectBoundSession({api,client,record,expected,authority,timeoutMs});
    if(a.backend==='codex')await bindCodexMode(a,record,client,authority,promise=>{
      controls.add(promise);
      return engine.mt(promise,timeoutMs);
    },expected);
    else {
      // Only the final native response can attest to the effective choice.
      // The local record may already contain ACPX's optimistic replay values.
      const options=loaded.nativeConfigOptions;
      if(expected.acpx?.current_model_id || expected.acpx?.session_options?.model)
        antigravitySelection({...expected.acpx,config_options:options});
      assertSavedOptions(record.acpx?.current_model_id,options,expected);
    }
    check(a.signal);
    await api.writeRecord(record);
    runtime=ownedRuntime({a,engine,api,client,record,expected});
    const result=await d.send({...a,record},{...binding,runtime});
    if(result.stopReason==='cancelled')stopped=result.requestId;
    return result;
  } catch(error) {
    if(!runtime)throw resumeFailure(error);
    if(confirmedRefusal(error,a,expected))throw error;
    await api.writeConfigState(record,{state:'unknown'}).catch(()=>{});
    turnFailure=unsettledTurn(error);
    throw turnFailure;
  } finally {
    try {
      await settleClient({task:a,runtime,client,controls,api,record:runtime && record,expected});
      if(stopped)await api.writeConfigState(record,{...prior,state:'confirmed',cancelledRequestId:stopped});
    }
    catch {throw turnFailure ?? fail('CLEANUP_FAILED','Native cleanup is unconfirmed; ownership remains blocked');}
    if(!runtime?.unsettled)try {try {await releaseLease?.();} finally {await release?.();}}
    catch {throw fail('CLEANUP_FAILED','Native ownership release is unconfirmed');}
  }
}

function controlResult(record,action,created){
  return {ok:true,exitCode:0,rows:[{action,created,acpxRecordId:record.acpxRecordId,
    acpxSessionId:record.acpSessionId,agentSessionId:record.agentSessionId,name:record.name}]};
}
function boundScope(record) {
  return {state:'confirmed',boundRecordId:record.acpxRecordId,boundNativeSessionId:record.acpSessionId,
    boundAgentSessionId:record.agentSessionId};
}

// Standalone configuration must use the same scope binding as send. Inline
// selection already runs under that guard and goes directly to strictConfigure.
export async function configureBoundSession(a,dependencies) {
  return configuredFirstTurn({...a,action:'configure',autoEnsure:false},(_,runtime)=>strictConfigure(a,runtime),dependencies);
}

/** Internal session admission. Caller holds the shared DSH session lock.
 * Only exact absence or a proved, explicitly corrected pre-prompt rejection
 * permits creation. Scope and record native guards never reclaim ownership.
 */
export async function configuredFirstTurn(a, existing, dependencies) {
  a={...a,cwd:resolve(a.cwd)};
  const d=dependencies??await prepareTurnRuntime();
  const {engine,api}=d;
  let request=a.executionConfig??{};
  const antigravity=a.backend==='antigravity';
  let selected,expectedCodex;
  const confirmSelection=current=>{
    if(antigravity && selected)confirmAntigravityPersistence(current.acpx,selected,request);
    else if(!antigravity)confirmCodexPersistence(current,expectedCodex);
  };
  check(a.signal);
  const launch=d.normalizeArgv(a.argv),scope={agentCommand:launch.agentCommand,cwd:a.cwd,name:a.session};
  const scopeId='ensure:'+createHash('sha256').update(JSON.stringify([d.canonical(scope.agentCommand),scope.cwd,scope.name])).digest('hex');
  const scopeRecord={acpxRecordId:scopeId};
  const releaseScope=await api.acquire(scopeRecord,a.signal);
  let releaseNative,releaseLease,client,record,expected,runtime,phase='initialization',acknowledged=[],configured=false,initializing=false,succeeded=false;
  let rejection,backendRejection,stopped,turnFailure,correction={},closing=false;
  const controls=new Set();
  const control=promise=>{controls.add(promise);promise.finally(()=>controls.delete(promise)).catch(()=>{});return engine.mt(promise,(a.timeout??180)*1000);};
  try {
    check(a.signal);
    const prior=await api.readConfigState(scopeRecord);
    const correcting=prior?.state==='failed' && prior.firstTurnRejected===true;
    if(['ensure','close','configure'].includes(a.action) && correcting)throw fail('CONFIGURATION_FAILED','An unsent first turn requires a new corrected send request');
    if(antigravity && correcting)throw fail('CONFIGURATION_FAILED','The rejected empty Antigravity session cannot be replaced');
    if(prior && prior.state!=='confirmed' && !correcting)throw uncertain();
    const found=await d.findExact(scope);
    if(found && (found.closed || found.name!==scope.name || found.cwd!==scope.cwd || !found.acpSessionId ||
       JSON.stringify(found.agentArgv)!==JSON.stringify(a.argv) ||
       (prior?.boundRecordId && (prior.boundRecordId!==found.acpxRecordId || prior.boundNativeSessionId!==found.acpSessionId ||
        prior.boundAgentSessionId!==found.agentSessionId))))
      throw fail('SESSION_MISMATCH','Session identity changed; no replacement is allowed');
    if(!['ensure','close'].includes(a.action) && antigravity && found?.acpx?.session_origin==='new' && !found.importedFrom && !found.messages?.length)
      throw fail('SESSION_MISMATCH','Cannot guarantee strict resume of an empty Antigravity session');
    if(!found && (a.autoEnsure===false || prior))throw fail('SESSION_MISMATCH','Expected session is missing; no replacement is allowed');
    if(found && !correcting){
      if(a.action==='configure' || a.action==='close')assertConfigIdentity(found,a.record);
      // A session may already exist before this route first uses it. Pin the
      // observed identity under the same scope guard as new sessions.
      if(!prior?.boundRecordId)await api.writeConfigState(scopeRecord,boundScope(found));
      check(a.signal);
      if(a.action==='ensure'||a.action==='close'){
        releaseNative=await api.acquire(found,a.signal);
        releaseLease=await api.guardAbsentOwner(found,a.signal);
        const state=await assertConfigurationReady(found,api);
        const {record:current}=await readSettledSession(api,found,state,a.signal);
        check(a.signal);
        if(a.action==='ensure')return controlResult(current,'session_ensured',false);
        // ACPX close-by-name may terminate an owner before it acquires the
        // turn. Retire only this idle, locked record using its native writer.
        try {
          closing=true;
          await api.writeRecord({...current,closed:true,closedAt:new Date().toISOString()});
          const saved=await api.readRecord(current.acpxRecordId);
          assertConfigIdentity(saved,current,true);
          if(saved.pid!=null || saved.lastRequestId!==current.lastRequestId || saved.lastSeq!==current.lastSeq)throw uncertain();
          closing=false;
          return controlResult(saved,'session_closed');
        } catch {
          throw fail('SESSION_OUTCOME_UNKNOWN','Session retirement was not confirmed');
        }
      }
      return await existing(found,d);
    }
    if(correcting && (found.acpxRecordId!==prior.rejectedRecordId || found.acpSessionId!==prior.rejectedNativeSessionId))throw uncertain();
    const recordId=correcting?found.acpxRecordId:randomUUID();
    releaseNative=await api.acquire({acpxRecordId:recordId},a.signal);
    releaseLease=await api.guardAbsentOwner({acpxRecordId:recordId},a.signal);
    check(a.signal);
    if(correcting){
      correction=await validateCorrection(api,found,prior,a);
      if(prior.phase==='configure_mode')request={...prior.requested,...request};
    }
    check(a.signal);
    const beforeSession=async()=>{
      check(a.signal);
      initializing=true;
      const pending={state:'pending',phase:'initialization',acknowledged:[],...correction};
      await api.writeConfigState(scopeRecord,pending);
      if(correcting)await api.writeConfigState(found,pending);
      check(a.signal);
    };
    client=new engine.J({...launch,...processDiagnostics(a),cwd:a.cwd,...acpxApprovals(a),authPolicy:a.cliConfig?.authPolicy});
    // No initial model shortcut: it can warn and continue. Native controls below
    // require exact acknowledgement before any user prompt is written.
    record=await engine.createSessionRecordWithClient(client,{...launch,cwd:a.cwd,name:a.session,signal:a.signal,beforeSession,timeoutMs:(a.timeout??180)*1000,onCreatedRecord:async r=>{
      if(!r.acpSessionId || r.acpxRecordId!==recordId || r.acpSessionId===correction.previousNativeSessionId ||
        r.name!==a.session || r.cwd!==a.cwd)throw uncertain();
      record=r;
      await api.writeConfigState(r,{state:'pending',requested:request,...correction});
      await api.writeRecord(r);
    }},recordId);
    expected=structuredClone(record);
    if(!antigravity)expectedCodex=selectionFor(record,request);
    if(a.action==='ensure'){
      succeeded=true;
      return controlResult(record,'session_ensured',true);
    }
    phase='persist';
    const authority={signal:a.signal,assertActive:()=>check(a.signal)};
    if(!antigravity || a.executionConfig){
      const configure=antigravity?configureAntigravity:configureCodex;
      selected=await configure({api,client,record,request,authority,acknowledged,
        control:task=>control(task()),setPhase:value=>{phase=value;}});
    }
    if(!antigravity){
      phase='configure_mode';
      await bindCodexMode(a,record,client,authority,control,record);
      phase='persist';await api.writeRecord(record);
    }
    phase='verify';check(a.signal);
    const saved=await api.readRecord(recordId);assertConfigIdentity(saved,expected);confirmSelection(saved);
    configured=true;
    runtime=ownedRuntime({a,engine,api,client,record,expected});
    const result=await d.send({...a,record}, {runtime,
      ...(selected?{expectedSelection:selected}:{})});
    if(result.stopReason==='cancelled')stopped=result.requestId;
    succeeded=true;
    return correction.previousNativeSessionId ? {...result,firstTurnInitialized:true,...correction} : result;
  } catch(error) {
    if(!configured)diagnose(a, 'setup.' + phase, {}, error);
    // Native creation can have succeeded before persistence/transport failed.
    // Preserve its identity and a blocker wherever available; never retry.
    if(record && !configured) {
      const code=rejectedOption(error,phase);
      if(code!==undefined && (!acknowledged.length || phase==='configure_mode') && !controls.size && a.requestId && !a.signal?.aborted) {
        // Tentative until finally proves the original record never received a
        // prompt, the native process exited and both rejection witnesses persist.
        if(phase==='configure_mode'){
          rejection={causeCode:code,phase,acknowledged};
          throw error;
        }
        rejection=normalizeConfigurationFailure({code},phase,[]);
        if(antigravity)throw fail('CONFIGURATION_FAILED','Antigravity rejected the initial selection; no prompt or replacement was attempted',rejection);
        throw rejected(rejection);
      }
      const details=normalizeConfigurationFailure(error,phase,acknowledged);
      try{await api.writeConfigState(record,{state:'unknown',...details,...correction});await api.writeRecord(record);}catch{}
      if(error.code==='CODEX_MODE_UNCONFIRMED')throw error;
      throw fail('CONFIGURATION_OUTCOME_UNKNOWN','Configured first-turn outcome is unknown; inspect without retrying',details);
    }
    if(configured){
      if(confirmedRefusal(error,a,expected)) {
        backendRejection=true;
        const refusal=fail(error.code,'The backend explicitly rejected this turn; no automatic retry was attempted',{
          confirmedBackendRejection:true,recordId:record.acpxRecordId,nativeSessionId:record.acpSessionId,...correction,
          ...(error.details.eventGap?{eventGap:error.details.eventGap}:{}),
        });
        refusal.reportedSelection=error.reportedSelection;
        throw refusal;
      }
      await api.writeConfigState(record,{state:'unknown',...correction}).catch(()=>{});
      turnFailure=unsettledTurn(error);
      throw turnFailure;
    }
    if(client && !initializing)throw startupFailure(error,a.signal);
    if(initializing)throw fail('CONFIGURATION_OUTCOME_UNKNOWN','Initial native connection is unconfirmed; inspect without retrying',normalizeConfigurationFailure(error,phase,acknowledged));
    throw error;
  } finally {
    // The public sink has bounded cleanup, but ownership must outlive the actual
    // native task. Never unlock while a timed-out promise can still checkpoint.
    try {
      const current=await settleClient({task:a,runtime,client,controls,api,record,expected});
      if(rejection){
        check(a.signal);
        await proveEmpty(api,current,expected,a.argv);
        const witness={state:'failed',firstTurnRejected:true,requestId:a.requestId,requested:request,
          rejectedRecordId:current.acpxRecordId,rejectedNativeSessionId:current.acpSessionId,
          rejectedAgentSessionId:current.agentSessionId,...rejection,...correction};
        await api.writeConfigState(current,witness);
        await api.writeConfigState(scopeRecord,witness);
      } else if(succeeded || backendRejection){
        confirmSelection(current);
        if(!runtime)await proveEmpty(api,current,expected,a.argv);
        await api.writeConfigState(record,{state:'confirmed',requested:request,...correction,...(stopped&&{cancelledRequestId:stopped})});
        await api.writeConfigState(scopeRecord,{...boundScope(current),...correction});
        diagnose(a,'binding.confirmed');
      }
    } catch(error) {
      const details=normalizeConfigurationFailure(error,'persist',acknowledged);
      if(record)await api.writeConfigState(record,{state:'unknown',...details,...correction}).catch(()=>{});
      // A live/unknown client may still write. Deliberately retain both guards;
      // explicit operator inspection is required, never automatic reclamation.
      if(configured)throw turnFailure ?? fail('CLEANUP_FAILED','Native cleanup is unconfirmed; ownership remains blocked');
      throw fail('CONFIGURATION_OUTCOME_UNKNOWN','Native cleanup is unconfirmed; ownership remains blocked',details);
    }
    try{
      if(!closing && !runtime?.unsettled)try{await releaseLease?.();}finally{await releaseNative?.();}
    }finally{await releaseScope();}
  }
}
function ownedRuntime({a,engine,api,client,record,expected}) {
  diagnose(a,'configured',()=>({nativeId:record.acpSessionId, acpx:PINNED_ACPX_VERSION,
    agentVersion:client.initializeResult?.agentInfo?.version, optionCount:record.acpx?.config_options?.length}));
  let active,shutdown,retired=false,closeFailure,confirmedCancellation=false,requestId,terminal;
  const handle={acpxRecordId:record.acpxRecordId,backendSessionId:record.acpSessionId,agentSessionId:record.agentSessionId,cwd:record.cwd};
  return {
    get terminal(){return terminal;},
    get unsettled(){return !!active && !terminal;},
    async getStatus(){
      const current=await api.readRecord(record.acpxRecordId);
      assertConfigIdentity(current,expected);
      if(active){
        if(shutdown)throw fail('SESSION_OUTCOME_UNKNOWN','Native shutdown already started');
        const tail=await api.readTail(current);
        if(current.lastRequestId!==requestId || !tail?.activeAnchored || tail.requestId!==null || tail.activePartial)
          throw fail('SESSION_OUTCOME_UNKNOWN','Native journal has not settled');
        if(confirmedCancellation && (tail.messageSequence!==current.lastSeq || !await api.verifyRetiredTurn(current,tail,a.signal,'cancelled')))
          throw fail('SESSION_OUTCOME_UNKNOWN','Native terminal request could not be verified');
        if(shutdown)throw fail('SESSION_OUTCOME_UNKNOWN','Native shutdown started before settlement confirmation');
        terminal={requestId,...(confirmedCancellation && {cancelledRequestId:requestId})};
      }
      return {...handle,models:{currentModelId:current.acpx?.current_model_id},details:{cwd:current.cwd,closed:current.closed,configOptions:current.acpx?.config_options??[]}};
    },
    startTurn(input){
      if(active||shutdown)throw fail('SESSION_BUSY','Owned first turn already admitted');
      const events=eventQueue(),controller=new AbortController();let startedResolve,startedReject;
      const promptStarted=new Promise((r,j)=>{startedResolve=r;startedReject=j;});promptStarted.catch(()=>{});
      const abort=()=>controller.abort(fail('ABORTED','Owned first turn cancelled'));
      input.signal?.addEventListener('abort',abort,{once:true});if(input.signal?.aborted)abort();
      const window=ownedPromptWindow(record.acpSessionId);
      const evidence=a.backend==='codex' ? createWindowsEvidence() : undefined;
      requestId=input.requestId;
      const result=engine.runOwnedSessionPrompt({sessionRecordId:record.acpxRecordId,requestId,prompt:input.text,client,
        onClientClosed:()=>{retired=true;},
        onClientCloseFailure:error=>{closeFailure=fail('CLEANUP_FAILED','Native client cleanup failed');diagnose(a,'client.close',{},error);},
        requiredLoadedSessionId:record.acpSessionId,requiredAgentSessionId:record.agentSessionId,strictResume:true,resumePolicy:'same-session-only',skipConfigurationForLoadedSession:true,
        ...acpxApprovals(a),
        timeoutMs:input.timeoutMs,promptRetries:0,ownedSignal:controller.signal,waitSignal:controller.signal,handleProcessInterrupts:false,
        onPromptRequestWritten:()=>{window.written();startedResolve();diagnose(a,'prompt.written');},
        outputFormatter:{...engine.s,onAcpMessage:(message,direction)=>{
          if(window.observe(message,direction)){
            events.push(publicNativeEvent(message,evidence));
          } else if(direction==='inbound' && message?.result &&
            ['end_turn','cancelled'].includes(message.result.stopReason) && window.confirmed(message.result.stopReason))
            diagnose(a,'prompt.'+message.result.stopReason);
        }},
      }).then(r=>{
        if(events.error)throw events.error;
        confirmedCancellation=r.stopReason==='cancelled' && !controller.signal.aborted && window.confirmed('cancelled');
        return {status:r.stopReason==='cancelled'?'cancelled':'completed',stopReason:r.stopReason,
          ...(confirmedCancellation&&evidence?{windowsCause:evidence.cause()}:{}),
          confirmedCancellation,permissionStats:window.scopedStats(r.permissionStats,r.stopReason)};
      },error=>{
        if(!closeFailure)diagnose(a,'turn.rejected',{},error);
        throw closeFailure ?? error;
      }).finally(()=>{startedReject(fail('TURN_INCOMPLETE','Turn settled before prompt admission'));input.signal?.removeEventListener('abort',abort);events.close();});
      active=result;result.catch(()=>{});
      return {promptStarted,events:events.iterate(),result,async cancel(){abort();await client.cancelActivePrompt(2500);}};
    },
    // The caller may time out observing shutdown. Settlement still awaits this original promise.
    shutdown(){return shutdown ??= Promise.allSettled([active]).then(()=>{
      if(closeFailure)throw closeFailure;
      if(!retired)return client.close(); // No ACPX retirement notification on early admission failure.
    });},
  };
}
