import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { configuredFirstTurn, strictFindExact, eventQueue } from './first-turn-lifecycle.mjs';
import { sharedSend, strictConfigure, loadConfigureRuntime } from './shared-send.mjs';
import { resolveAcpxPaths } from '../../integrations/acpx/runtime-paths.mjs';
import { loadOwnedTurnRuntime } from '../../integrations/acpx/owned-turn-runtime.mjs';
import { run, serializeError } from './runner.mjs';
import { createHash } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';

test('owned event queue releases consumed references under continuous backlog',async()=>{
  const queue=eventQueue(),iterator=queue.iterate();queue.push({text:'seed'});
  for(let i=0;i<3000;i++){queue.push({text:String(i)});await iterator.next();assert.ok(queue.retainedSlots<=1025);}
  queue.close();for await(const event of iterator){};
  assert.equal(queue.retainedSlots,0);
});

// Native disk writer/journal run unchanged, but all HOME paths are an isolated
// temp fixture and the client is in-memory: no subprocess, model or user state.
for(const scenario of ['success','create-failure','model-failure','unsupported-model','effort-failure','partial-failure','rejection-close-failure','rejection-history','rejection-lease','rejection-marker','backend-rejected','backend-uncertain','backend-tail-mismatch','marker-failure','close-failure','close-once-failure','cancel'])test(`real pinned engine owned lifecycle: ${scenario}`,async()=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'dsh-owned-turn-'));
  const original=os.homedir;os.homedir=()=>home;
  try {
    const RUNTIME_URL=resolveAcpxPaths().runtimeUrl;
    const native=await loadOwnedTurnRuntime(RUNTIME_URL);
    const api=await loadConfigureRuntime();
    if(scenario==='marker-failure'){const write=api.writeConfigState;api.writeConfigState=async(r,s)=>{if(!r.acpxRecordId.startsWith('ensure:'))throw Error('PRIVATE disk failure');return write(r,s);};}
    const storage=await import(new URL('./ipc-CyhxsuDZ.js',RUNTIME_URL));
    const registry=await import(new URL('./agent-registry-CxpAF3nI.js',RUNTIME_URL));
    const calls=[],states=new Map();let client,finishPrompt,closeCalls=0;
    const controller=new AbortController();
    const config=(model='default',effort='low')=>[
      {id:'model',name:'Model',type:'select',category:'model',currentValue:model,options:[{value:'default',name:'Default'},{value:'wanted',name:'Wanted'}]},
      {id:'reasoning_effort',name:'Effort',type:'select',category:'thought_level',currentValue:effort,options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
    ];
    class MockClient {
      constructor(){client=this;this.alive=false;this.model='default';this.effort='low';this.initializeResult={protocolVersion:1,agentCapabilities:{}};}
      async start(){calls.push('start');this.alive=true;}
      async createSession(){calls.push('create');if(scenario==='create-failure')throw Error('PRIVATE backend failure');this.id=`native-${states.size+1}`;states.set(this.id,{rollout:false});return {sessionId:this.id,agentSessionId:this.id,configOptions:config(),configOptionsPresent:true};}
      hasReusableSession(id){return this.alive&&id===this.id;}
      async setSessionModel(id,value){
        assert.equal(this.alive,true);calls.push('model');
        if(id==='native-1' && (scenario==='model-failure'||scenario.startsWith('rejection-')))throw Object.assign(Error('PRIVATE rejected'),{code:-32602});
        if(id==='native-1' && scenario==='unsupported-model')throw Object.assign(Error('PRIVATE rejected'),{code:'ACP_MODEL_UNSUPPORTED'});
        this.model=value;return {configOptions:config(this.model,this.effort),configOptionsPresent:true};
      }
      async setSessionConfigOption(id,key,value){
        assert.equal(this.alive,true);calls.push('effort');
        if(id==='native-1' && ['effort-failure','partial-failure'].includes(scenario))throw Object.assign(Error('PRIVATE rejected'),{acp:{code:-32602}});
        this.effort=value;return {configOptions:config(this.model,this.effort),configOptionsPresent:true};
      }
      getAgentLifecycleSnapshot(){return {running:this.alive};}
      getPermissionStats(){return {requested:0,approved:0,denied:0,cancelled:0};}
      updateRuntimeOptions(){}
      setEventHandlers(handlers){this.handlers=handlers;}
      clearEventHandlers(){this.handlers=null;}
      hasActivePrompt(){return false;}
      hasUnresolvedPrompt(){return false;}
      async cancelActivePrompt(){calls.push('cancel');if(finishPrompt)finishPrompt({stopReason:'cancelled'});}
      async close(){if(['close-failure','rejection-close-failure'].includes(scenario)||scenario==='close-once-failure'&&++closeCalls===1)throw Error('PRIVATE close failure');if(this.alive)calls.push('close');this.alive=false;}
      supportsResumeSession(){return true;}
      async resumeSession(id){calls.push('resume');if(!states.get(id)?.rollout)throw Object.assign(Error('no rollout'),{code:-32603});this.id=id;return {sessionId:id,agentSessionId:id,configOptions:config(),models:native.q({config_options:config()}),configOptionsPresent:true};}
      async prompt(id,prompt,written){
        calls.push('prompt');assert.equal(this.alive,true);assert.equal(this.model,id==='native-1'?'wanted':'default');assert.equal(this.effort,id==='native-1'?'high':'low');states.get(id).rollout=true;written?.();
        const record=(await storage.F(registry.S(['fake-native']).agentCommand)).find(r=>r.acpSessionId===id);assert.equal((await api.readConfigState(record)).state,'pending','initialization must remain blocked until native settlement');
        if(scenario==='cancel'){setImmediate(()=>controller.abort());return new Promise(r=>{finishPrompt=r;});}
        const answer=scenario.startsWith('backend-')?"The 'wanted' model is not supported when using Codex with a ChatGPT account.":'public answer';
        for(const [sessionUpdate,text] of [['agent_thought_chunk','PRIVATE'],['agent_message_chunk',answer]]){
          const params={sessionId:id,update:{sessionUpdate,content:{type:'text',text}}};
          const message={jsonrpc:'2.0',method:'session/update',params};
          this.handlers.onAcpMessage('inbound',message);this.handlers.onAcpOutputMessage('inbound',message);this.handlers.onSessionUpdate(params);
        }
        return {stopReason:'end_turn'};
      }
    }
    const deps={engine:{...native,J:MockClient},api,normalizeArgv:registry.S,canonical:storage.U,
      findExact:scope=>strictFindExact(storage,scope),send:sharedSend};
    const events=[];const args={backend:'codex',signal:controller.signal,cwd:home,session:'fresh',argv:['fake-native'],prompt:'real user prompt',requestId:'stable-request',permissions:'deny-all',executionConfig:{model:'wanted',reasoningEffort:'high'},onEvents:async batch=>events.push(...batch)};
    const send=(input=args)=>configuredFirstTurn(input,()=>assert.fail('must not attempt resume of rejected native'),deps);
    if(scenario.startsWith('backend-')){
      if(scenario==='backend-tail-mismatch')api.verifyRetiredTurn=async()=>false;
      if(scenario==='backend-uncertain')deps.send=async(a,options)=>{
        try{return await sharedSend(a,options);}catch(error){delete error.details.confirmedBackendRejection;throw error;}
      };
      const certain=scenario==='backend-rejected';
      await assert.rejects(send(),{code:certain?'MODEL_UNSUPPORTED':'CONFIGURATION_OUTCOME_UNKNOWN'});
      const record=(await storage.F(registry.S(args.argv).agentCommand))[0];
      assert.equal((await api.readConfigState(record)).state,certain?'confirmed':'unknown');
      assert.equal(calls.filter(c=>c==='prompt').length,1);
      return;
    }
    if(scenario==='effort-failure')args.executionConfig={reasoningEffort:'high'};
    if(['model-failure','unsupported-model','effort-failure','rejection-history','rejection-marker','rejection-lease'].includes(scenario)){
      await assert.rejects(send(),e=>e.code==='CONFIGURATION_FAILED'&&e.details.acknowledged.length===0);
      assert.equal(calls.includes('prompt'),false);
      const first=(await storage.F(registry.S(args.argv).agentCommand))[0];
      const marker=await api.readConfigState(first);
      assert.equal(marker.firstTurnRejected,true);assert.equal(marker.state,'failed');assert.equal(first.messages.length,0);
      const correction=scenario==='effort-failure'?{reasoningEffort:'low'}:{model:'default'};
      const corrected={...args,requestId:'new-request',executionConfig:correction};
      await assert.rejects(send({...args,executionConfig:correction}),{code:'CONFIGURATION_FAILED'});
      await assert.rejects(send({...args,requestId:'new-request'}),{code:'CONFIGURATION_FAILED'});
      assert.equal(calls.filter(c=>c==='create').length,1);
      if(scenario.startsWith('rejection-')){
        if(scenario==='rejection-history'){first.lastRequestId='changed';await api.writeRecord(first);}
        if(scenario==='rejection-marker')await api.writeConfigState(first,{state:'unknown'});
        if(scenario==='rejection-lease')await writeFile(path.join(home,'.acpx','queues',createHash('sha256').update(first.acpxRecordId).digest('hex').slice(0,24)+'.lock'),'unreadable');
        await assert.rejects(send(corrected));assert.equal(calls.filter(c=>c==='create').length,1);return;
      }
      const result=await send(corrected);
      assert.equal(result.recordId,first.acpxRecordId);assert.equal(result.previousNativeSessionId,'native-1');
      assert.equal(result.nativeSessionId,'native-2');assert.equal(result.initializationReason,'explicit-first-turn-correction');
      assert.equal(calls.filter(c=>c==='create').length,2);assert.equal(calls.filter(c=>c==='prompt').length,1);
      const final=await api.readRecord(first.acpxRecordId);assert.equal(final.lastRequestId,'new-request');
      assert.equal((await api.readConfigState(final)).previousNativeSessionId,'native-1');
      return;
    }
    if(scenario!=='success'){
      await assert.rejects(configuredFirstTurn(args,()=>assert.fail('must remain new'),deps),e=>{assert.equal(e.code,'CONFIGURATION_OUTCOME_UNKNOWN');assert.equal(JSON.stringify(serializeError(e)).includes('PRIVATE'),false);return true;});
      if(['create-failure','model-failure','marker-failure'].includes(scenario))assert.equal(calls.includes('prompt'),false);
      const before=calls.length;
      await assert.rejects(configuredFirstTurn({...args,signal:undefined},()=>assert.fail('unknown cannot bypass blocker'),deps));
      assert.equal(calls.length,before,'unknown never retries native actions');
      const files=await readdir(storage.gt());
      if(scenario==='marker-failure')assert.equal(files.some(f=>/^[a-f0-9-]{36}\.json$/.test(f)),false,'no record is published when its blocker cannot persist');
      if(['close-failure','rejection-close-failure','backend-tail-mismatch'].includes(scenario))assert.ok(files.some(f=>f.endsWith('.stream.lock')),'unconfirmed close retains ownership');
      else assert.equal(files.some(f=>f.endsWith('.stream.lock')),false);
      return;
    }
    const result=await configuredFirstTurn(args,()=>assert.fail('new must not route existing'),deps);
    assert.equal(result.text,'public answer');assert.equal(result.nativeSessionId,'native-1');assert.equal(result.requestId,'stable-request');
    assert.deepEqual(calls,['start','create','model','effort','prompt','close']);
    assert.equal(JSON.stringify(events).includes('PRIVATE'),false);
    const record=await api.readRecord(result.recordId),tail=await api.readTail(record);
    assert.equal(record.lastRequestId,'stable-request');assert.equal(tail.requestId,null);assert.equal(tail.activeAnchored,true);assert.equal(tail.activePartial,false);
    assert.equal((await api.readConfigState(record)).state,'confirmed');
    let routed;
    await configuredFirstTurn(args,async existing=>{routed=existing;return 'strict-route';},deps);
    assert.equal(routed.acpSessionId,'native-1');assert.equal(calls.filter(c=>c==='create').length,1);
    assert.equal(client.alive,false);
    const originalEngine=await import(new URL('./queue-owner-runtime-gIOqwtV0.js',RUNTIME_URL));
    const restored=await originalEngine.E({sessionRecordId:record.acpxRecordId,strictResume:true,resumePolicy:'same-session-only',createClient:()=>new MockClient(),loadRecord:async()=>structuredClone(record),saveRecord:r=>api.writeRecord(r),run:async({sessionId})=>{assert.equal(sessionId,'native-1');}});
    assert.equal(restored.record.acpSessionId,'native-1');assert.equal(calls.filter(c=>c==='create').length,1);assert.equal(calls.filter(c=>c==='resume').length,1);
    // The reconnect reported the simulated desktop default. acpx must replay
    // the saved per-session choice before handing the thread to the caller.
    assert.equal(restored.record.acpx.current_model_id,'wanted');
    assert.equal(restored.record.acpx.session_options.model,'wanted');
    const other=await configuredFirstTurn({...args,session:'other',requestId:'other-id',executionConfig:{model:'default'}},()=>assert.fail('unexpected reuse'),deps);
    assert.equal(other.nativeSessionId,'native-2');assert.equal(other.model,'default');
    assert.equal((await api.readRecord(result.recordId)).acpx.current_model_id,'wanted');
    const before=await api.readRecord(other.recordId);
    Object.assign(before,{lastAgentExitAt:new Date().toISOString(),lastAgentExitSignal:'SIGTERM',lastAgentExitCode:null,lastAgentDisconnectReason:'process_exit'});
    await api.writeRecord(before);
    const status={action:'status_snapshot',status:'dead',signal:'SIGTERM',acpxRecordId:other.recordId,acpxSessionId:other.nativeSessionId,agentSessionId:before.agentSessionId,lastPromptTime:before.lastPromptAt};
    let probes=0;
    const cli=async argv=>{if(argv.includes('status'))probes++;return {rows:argv.includes('status')?[status]:argv.includes('config')?[{agents:{codex:{argv:args.argv}}}]:[await api.readRecord(other.recordId)]};};
    const switchModel=()=>run({backend:'codex',cwd:home,session:'other',action:'configure',model:'wanted'},cli,{
      strictConfigure:a=>strictConfigure(a,{loadConfigureRuntime:async()=>({...api,withConnectedSession:o=>originalEngine.E({...o,createClient:()=>new MockClient()})})})});
    const queueDir=path.join(home,'.acpx','queues');await mkdir(queueDir,{recursive:true});
    const lease=path.join(queueDir,createHash('sha256').update(other.recordId).digest('hex').slice(0,24)+'.lock');
    await writeFile(lease,'malformed owner');
    await assert.rejects(switchModel(),{code:'SESSION_STATUS_UNKNOWN'});
    assert.equal(calls.filter(c=>c==='resume').length,1);
    assert.equal(probes,0,'acpx status can reclaim stale leases; never probe until absence is locked');
    await unlink(lease);
    const switched=await switchModel();assert.equal(probes,1);
    assert.equal(switched.session.nativeSessionId,other.nativeSessionId);assert.equal(switched.session.model,'wanted');
    assert.deepEqual((await api.readRecord(other.recordId)).messages,before.messages);
    assert.equal((await api.readRecord(result.recordId)).acpx.session_options.model,'wanted');
    assert.equal(calls.filter(c=>c==='create').length,2);assert.equal(calls.filter(c=>c==='prompt').length,2);
    await writeFile(path.join(storage.gt(),'broken.json'),'not json');
    await assert.rejects(strictFindExact(storage,{agentCommand:registry.S(['fake-native']).agentCommand,cwd:home,name:'other'}),{code:'SESSION_STATUS_UNKNOWN'});
  } finally {os.homedir=original;await rm(home,{recursive:true,force:true});}
});
