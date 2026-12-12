import { randomUUID, createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { confirmCodexOption, loadConfigureRuntime, sharedSend } from './shared-send.mjs';
import { resolveAcpxPaths } from '../../integrations/acpx/runtime-paths.mjs';
import { normalizeConfigurationFailure } from './configuration-error.mjs';
import { loadOwnedTurnRuntime } from '../../integrations/acpx/owned-turn-runtime.mjs';

const fail=(code,message,details)=>Object.assign(new Error(message),{code,...(details?{details}:{})});
function check(signal) { if(signal?.aborted)throw fail('ABORTED','Configured first turn aborted'); }
function confirm(record,request) {
  const options=record.acpx?.config_options??[];
  if(request.model!==undefined && record.acpx?.current_model_id!==request.model && !options.some(o=>o.category==='model'&&o.currentValue===request.model))throw fail('CONFIGURATION_MISMATCH','Requested model was not confirmed');
  if(request.reasoningEffort!==undefined && !options.some(o=>o.category==='thought_level'&&o.currentValue===request.reasoningEffort))throw fail('CONFIGURATION_MISMATCH','Requested effort was not confirmed');
}
function identity(current,expected) {
  if(!current || current.closed || current.acpxRecordId!==expected.acpxRecordId || current.acpSessionId!==expected.acpSessionId || current.agentSessionId!==expected.agentSessionId || current.cwd!==expected.cwd || current.name!==expected.name)throw fail('SESSION_MISMATCH','First-turn session identity changed');
}
function publicNativeEvent(message) {
  if(message?.method!=='session/update')return null;
  const u=message.params?.update;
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
async function productionDependencies() {
  const RUNTIME_URL=resolveAcpxPaths().runtimeUrl;
  const engine=await loadOwnedTurnRuntime(RUNTIME_URL);
  const api=await loadConfigureRuntime();
  const [storage,registry]=await Promise.all([import(new URL('./ipc-CyhxsuDZ.js',RUNTIME_URL)),import(new URL('./agent-registry-CxpAF3nI.js',RUNTIME_URL))]);
  return {engine,api,normalizeArgv:registry.S,canonical:storage.U,
    findExact:scope=>strictFindExact(storage,scope),send:sharedSend};
}
const uncertain = () => fail('CONFIGURATION_OUTCOME_UNKNOWN','First-turn identity or settlement could not be proven; no retry is allowed');
const rejected = details => fail('CONFIGURATION_FAILED','The initial option was rejected before any prompt; explicitly send a corrected selection with a new request ID',details);
function rejectedOption(error,phase) {
  if(!['configure_model','configure_effort'].includes(phase))return;
  if(error?.code===-32602 || error?.acp?.code===-32602)return -32602;
  if(phase==='configure_model' && ['ACP_MODEL_UNSUPPORTED','REQUESTED_MODEL_UNSUPPORTED'].includes(error?.code))return error.code;
}
async function proveEmpty(api,record,expected,argv) {
  identity(record,expected);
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
  const field=prior.phase==='configure_model'?'model':'reasoningEffort';
  for(const witness of [prior,marker]) {
    if(witness?.state!=='failed' || witness.firstTurnRejected!==true ||
       witness.rejectedRecordId!==current.acpxRecordId || witness.rejectedNativeSessionId!==current.acpSessionId ||
       witness.rejectedAgentSessionId!==current.agentSessionId || witness.requestId!==prior.requestId || !witness.requestId ||
       witness.phase!==prior.phase || witness.causeCode!==prior.causeCode ||
       rejectedOption({code:witness.causeCode},witness.phase)===undefined ||
       !Array.isArray(witness.acknowledged) || witness.acknowledged.length || !witness.requested?.[field] ||
       JSON.stringify(witness.requested)!==JSON.stringify(prior.requested))throw uncertain();
  }
  const value=a.executionConfig[field];
  if(!a.requestId || a.requestId===prior.requestId || value===undefined || value===prior.requested[field])
    throw rejected(normalizeConfigurationFailure({code:prior.causeCode},prior.phase,[]));
  return {previousNativeSessionId:current.acpSessionId,initializationReason:'explicit-first-turn-correction'};
}
/** Internal configured-send admission. Caller holds the shared DSH session lock.
 * Only exact absence or a proved, explicitly corrected pre-prompt rejection
 * permits creation. Scope and record native guards never reclaim ownership.
 */
export async function configuredFirstTurn(a, existing, dependencies) {
  a={...a,cwd:resolve(a.cwd)};
  const d=dependencies??await productionDependencies();
  const {engine,api}=d,request=a.executionConfig;
  check(a.signal);
  const launch=d.normalizeArgv(a.argv),scope={agentCommand:launch.agentCommand,cwd:a.cwd,name:a.session};
  const scopeId='ensure:'+createHash('sha256').update(JSON.stringify([d.canonical(scope.agentCommand),scope.cwd,scope.name])).digest('hex');
  const scopeRecord={acpxRecordId:scopeId};
  const releaseScope=await api.acquire(scopeRecord,a.signal);
  let releaseNative,releaseLease,client,record,expected,runtime,phase='initialization',acknowledged=[],configured=false,initializing=false,succeeded=false;
  let rejection,backendRejection,correction={};
  const controls=new Set();
  const control=promise=>{controls.add(promise);promise.finally(()=>controls.delete(promise)).catch(()=>{});return engine.mt(promise,(a.timeout??180)*1000);};
  try {
    check(a.signal);
    const prior=await api.readConfigState(scopeRecord);
    const correcting=prior?.state==='failed' && prior.firstTurnRejected===true;
    if(prior && prior.state!=='confirmed' && !correcting)throw uncertain();
    const found=await d.findExact(scope);
    if(found && !correcting)return await existing(found);
    if(correcting && (!found || found.closed || found.name!==a.session || found.cwd!==a.cwd ||
       found.acpxRecordId!==prior.rejectedRecordId || found.acpSessionId!==prior.rejectedNativeSessionId))throw uncertain();
    const recordId=correcting?found.acpxRecordId:randomUUID();
    releaseNative=await api.acquire({acpxRecordId:recordId},a.signal);
    releaseLease=await api.guardAbsentOwner({acpxRecordId:recordId},a.signal);
    check(a.signal);
    if(correcting)correction=await validateCorrection(api,found,prior,a);
    check(a.signal);
    initializing=true;
    await api.writeConfigState(scopeRecord,{state:'pending',phase:'initialization',acknowledged:[],...correction});
    if(correcting){
      await api.writeConfigState(found,{state:'pending',phase:'initialization',acknowledged:[],...correction});
    }
    check(a.signal);
    client=new engine.J({...launch,cwd:a.cwd,permissionMode:a.permissions??'approve-reads',nonInteractivePermissions:a.cliConfig?.nonInteractivePermissions??'deny',authPolicy:a.cliConfig?.authPolicy});
    // No initial model shortcut: it can warn and continue. Native controls below
    // require exact acknowledgement before any user prompt is written.
    record=await engine.createSessionRecordWithClient(client,{...launch,cwd:a.cwd,name:a.session,signal:a.signal,timeoutMs:(a.timeout??180)*1000,onCreatedRecord:async r=>{
      if(!r.acpSessionId || r.acpxRecordId!==recordId || r.acpSessionId===correction.previousNativeSessionId ||
        r.name!==a.session || r.cwd!==a.cwd)throw uncertain();
      record=r;
      await api.writeConfigState(r,{state:'pending',requested:request,...correction});
      await api.writeRecord(r);
    }},recordId);
    expected=structuredClone(record);
    phase='persist';await api.writeConfigState(record,{state:'pending',requested:request,...correction});
    const authority={signal:a.signal,assertActive:()=>check(a.signal)};
    if(request.model!==undefined){
      phase='configure_model';check(a.signal);
      const models=engine.q(record.acpx),resolved=engine.et({requestedModel:request.model,models,agentCommand:record.agentCommand});
      const response=await control(client.setSessionModel(record.acpSessionId,request.model,models,authority));
      phase='verify';confirmCodexOption(response,models?.configId??'model',request.model);
      record.acpx=engine.j(record.acpx,request.model,response,resolved);
      phase='verify';check(a.signal);confirm(record,{model:request.model});
      phase='persist';await api.writeRecord(record);acknowledged.push('model');
    }
    if(request.reasoningEffort!==undefined){
      phase='configure_effort';check(a.signal);
      const key='reasoning_effort',models=engine.q(record.acpx);
      const {modelConfigId,resolvedValue}=engine.$({configId:key,value:request.reasoningEffort,models,agentCommand:record.agentCommand});
      const response=await control(client.setSessionConfigOption(record.acpSessionId,key,request.reasoningEffort,models,authority));
      phase='verify';confirmCodexOption(response,key,request.reasoningEffort);
      if(request.model!==undefined)confirmCodexOption(response,modelConfigId??'model',request.model);
      record.acpx=engine.O(record.acpx,key,request.reasoningEffort,response,modelConfigId,resolvedValue);
      phase='verify';check(a.signal);confirm(record,request);
      phase='persist';await api.writeRecord(record);acknowledged.push('reasoning_effort');
    }
    phase='verify';check(a.signal);identity(await api.readRecord(recordId),expected);confirm(await api.readRecord(recordId),request);
    configured=true;
    runtime=ownedRuntime({a,engine,api,client,record,expected});
    const result=await d.send({...a,record}, {assertConfigurationReady:async()=>{},strictInitialIdentity:true,createRuntime:async()=>runtime});
    succeeded=true;
    return correction.previousNativeSessionId ? {...result,firstTurnInitialized:true,...correction} : result;
  } catch(error) {
    // Native creation can have succeeded before persistence/transport failed.
    // Preserve its identity and a blocker wherever available; never retry.
    if(record && !configured) {
      const code=rejectedOption(error,phase);
      if(code!==undefined && !acknowledged.length && !controls.size && a.requestId && !a.signal?.aborted) {
        // Tentative until finally proves the original record never received a
        // prompt, the native process exited and both rejection witnesses persist.
        rejection=normalizeConfigurationFailure({code},phase,[]);
        throw rejected(rejection);
      }
      const details=normalizeConfigurationFailure(error,phase,acknowledged);
      try{await api.writeConfigState(record,{state:'unknown',...details,...correction});await api.writeRecord(record);}catch{}
      throw fail('CONFIGURATION_OUTCOME_UNKNOWN','Configured first-turn outcome is unknown; inspect without retrying',details);
    }
    if(configured){
      if(['MODEL_UNSUPPORTED','MODEL_AT_CAPACITY'].includes(error?.code) && error.details?.confirmedBackendRejection===true &&
        !error.details.cleanupErrors?.length && !a.signal?.aborted && a.requestId &&
        error.details.recordId===expected.acpxRecordId && error.details.nativeSessionId===expected.acpSessionId) {
        backendRejection=true;
        throw fail(error.code,'The backend explicitly rejected this turn; no automatic retry was attempted',{
          confirmedBackendRejection:true,recordId:record.acpxRecordId,nativeSessionId:record.acpSessionId,...correction,
          ...(error.details.eventGap?{eventGap:error.details.eventGap}:{}),
        });
      }
      const details=normalizeConfigurationFailure(error,'verify',acknowledged);
      await api.writeConfigState(record,{state:'unknown',...details,...correction}).catch(()=>{});
      const publicDetails={};
      for(const key of ['recordId','nativeSessionId','partialText','traceAvailable','trace','summary','eventWarning','eventGap'])if(error.details?.[key]!==undefined)publicDetails[key]=error.details[key];
      if(error.details?.cleanupErrors?.length)publicDetails.cleanupErrors=error.details.cleanupErrors.map(e=>({code:normalizeConfigurationFailure(e,'persist',[]).causeCode,message:'Native cleanup was not confirmed'}));
      throw fail('CONFIGURATION_OUTCOME_UNKNOWN','First-turn settlement is unconfirmed; inspect without retrying',{...publicDetails,...details});
    }
    if(initializing)throw fail('CONFIGURATION_OUTCOME_UNKNOWN','Initial native connection is unconfirmed; inspect without retrying',normalizeConfigurationFailure(error,phase,acknowledged));
    throw error;
  } finally {
    // The public sink has bounded cleanup, but ownership must outlive the actual
    // native task. Never unlock while a timed-out promise can still checkpoint.
    try {
      await runtime?.settled();if(client)await client.close();
      await Promise.allSettled([...controls]);
      if(record){
        const current=await api.readRecord(record.acpxRecordId);
        if(current){
          identity(current,expected??record);
          const snapshot=client.getAgentLifecycleSnapshot();
          if(snapshot?.running!==false || client.hasActivePrompt() || client.hasUnresolvedPrompt())throw uncertain();
          engine.R(current,snapshot);
          await api.writeRecord(current);
        }
      }
      if(rejection){
        check(a.signal);
        const current=await api.readRecord(record.acpxRecordId);
        await proveEmpty(api,current,expected,a.argv);
        const witness={state:'failed',firstTurnRejected:true,requestId:a.requestId,requested:request,
          rejectedRecordId:current.acpxRecordId,rejectedNativeSessionId:current.acpSessionId,
          rejectedAgentSessionId:current.agentSessionId,...rejection,...correction};
        await api.writeConfigState(current,witness);
        await api.writeConfigState(scopeRecord,witness);
      } else if(succeeded || backendRejection){
        const current=await api.readRecord(record.acpxRecordId);identity(current,expected);confirm(current,request);
        if(backendRejection){
          const tail=await api.readTail(current);
          if(current.lastRequestId!==a.requestId || !tail?.activeAnchored || tail.activePartial || tail.requestId!==null ||
             tail.messageSequence!==current.lastSeq || !await api.verifyRetiredTurn(current,tail,a.signal))throw uncertain();
        }
        await api.writeConfigState(record,{state:'confirmed',requested:request,...correction});
        await api.writeConfigState(scopeRecord,{state:'confirmed',...correction});
      }
    } catch(error) {
      const details=normalizeConfigurationFailure(error,'persist',acknowledged);
      if(record)await api.writeConfigState(record,{state:'unknown',...details,...correction}).catch(()=>{});
      // A live/unknown client may still write. Deliberately retain both guards;
      // explicit operator inspection is required, never automatic reclamation.
      throw fail('CONFIGURATION_OUTCOME_UNKNOWN','Native cleanup is unconfirmed; ownership remains blocked',details);
    }
    try{try{await releaseLease?.();}finally{await releaseNative?.();}}finally{await releaseScope();}
  }
}
function ownedRuntime({a,engine,api,client,record,expected}) {
  let active,closed=false;
  const handle={acpxRecordId:record.acpxRecordId,backendSessionId:record.acpSessionId,agentSessionId:record.agentSessionId,cwd:record.cwd};
  return {
    async findSession(){return handle;},
    async getStatus(){const current=await api.readRecord(record.acpxRecordId);identity(current,expected);if(active){const tail=await api.readTail(current);if(current.lastRequestId!==a.requestId&&a.requestId!==undefined||!tail?.activeAnchored||tail.requestId!==null||tail.activePartial)throw fail('SESSION_OUTCOME_UNKNOWN','Native journal has not settled');}return {...handle,models:{currentModelId:current.acpx?.current_model_id},details:{cwd:current.cwd,closed:current.closed,configOptions:current.acpx?.config_options??[]}};},
    startTurn(input){
      if(active||closed)throw fail('SESSION_BUSY','Owned first turn already admitted');
      const events=eventQueue(),controller=new AbortController();let startedResolve,startedReject;
      const promptStarted=new Promise((r,j)=>{startedResolve=r;startedReject=j;});promptStarted.catch(()=>{});
      const abort=()=>controller.abort(fail('ABORTED','Owned first turn cancelled'));
      input.signal?.addEventListener('abort',abort,{once:true});if(input.signal?.aborted)abort();
      const result=engine.runOwnedSessionPrompt({sessionRecordId:record.acpxRecordId,requestId:input.requestId,prompt:input.text,client,
        requiredLoadedSessionId:record.acpSessionId,strictResume:true,resumePolicy:'same-session-only',skipConfigurationForLoadedSession:true,
        permissionMode:a.permissions??'approve-reads',nonInteractivePermissions:a.cliConfig?.nonInteractivePermissions??'deny',
        timeoutMs:input.timeoutMs,promptRetries:0,ownedSignal:controller.signal,waitSignal:controller.signal,handleProcessInterrupts:false,
        onPromptRequestWritten:startedResolve,
        outputFormatter:{...engine.s,onAcpMessage:message=>events.push(publicNativeEvent(message))},
      }).then(r=>{if(events.error)throw events.error;return {status:r.stopReason==='cancelled'?'cancelled':'completed',stopReason:r.stopReason};}).finally(()=>{startedReject(fail('TURN_INCOMPLETE','Turn settled before prompt admission'));input.signal?.removeEventListener('abort',abort);events.close();});
      active=result;result.catch(()=>{});
      return {promptStarted,events:events.iterate(),result,async cancel(){abort();await client.cancelActivePrompt(2500);}};
    },
    async settled(){if(active)await active.catch(()=>{});},
    async shutdown(){closed=true;if(active)await active.catch(()=>{});await client.close();},
  };
}
