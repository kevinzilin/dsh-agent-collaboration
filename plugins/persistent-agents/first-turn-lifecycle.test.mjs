import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { configureBoundSession, configuredFirstTurn, resumeBoundTurn, strictFindExact, eventQueue } from './first-turn-lifecycle.mjs';
import { sharedSend, strictConfigure, loadConfigureRuntime } from './shared-send.mjs';
import { resolveAcpxPaths } from '../../integrations/acpx/runtime-paths.mjs';
import { loadOwnedTurnRuntime } from '../../integrations/acpx/owned-turn-runtime.mjs';
import { run, serializeError } from './runner.mjs';
import { createHash } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';

test('offline sends without an injected native client stop before opening the user profile',async()=>{
  assert.ok(process.env.NODE_TEST_CONTEXT);
  await assert.rejects(configuredFirstTurn({cwd:process.cwd()}),{code:'OFFLINE_TEST'});
  await assert.rejects(resumeBoundTurn({},{}),{code:'OFFLINE_TEST'});
});

test('owned event queue releases consumed references under continuous backlog',async()=>{
  const queue=eventQueue(),iterator=queue.iterate();queue.push({text:'seed'});
  for(let i=0;i<3000;i++){queue.push({text:String(i)});await iterator.next();assert.ok(queue.retainedSlots<=1025);}
  queue.close();for await(const event of iterator){};
  assert.equal(queue.retainedSlots,0);
});

// Native disk writer/journal run unchanged, but all HOME paths are an isolated
// temp fixture and the client is in-memory: no subprocess, model or user state.
for(const scenario of ['resume-start','configure-start','resume-stale','configure-readback','effort-drift','bound-controls','success','create-failure','model-failure','unsupported-model','effort-failure','partial-failure','rejection-close-failure','rejection-history','rejection-lease','rejection-marker','backend-rejected','backend-uncertain','backend-tail-mismatch','marker-failure','close-failure','close-once-failure','cancel','native-denied','native-cancelled','native-tail-mismatch','native-no-rpc','native-resume-io',
  'codex-saved-mode','codex-history-proof','codex-mode-witness','codex-journal','codex-auth-after-write','codex-rpc-auth','codex-disconnect','codex-private-error',
  'codex-configure-close','codex-configure-write','codex-configure-live','codex-configure-stale',
  'agy-resume','agy-wrong-agent','agy-resume-model','agy-resume-effort','agy-resume-default','agy-resume-unknown','agy-resume-startup','agy-resume-error','agy-resume-replay',
  'agy-success','agy-default','agy-effort-only','agy-existing-only','agy-rejected','agy-no-ack','agy-model-drift','agy-unadvertised-effort',
  'agy-denied','agy-cancelled','agy-empty','agy-answered','agy-foreign','agy-outside','agy-noproof','agy-mixed'])test(`real pinned engine owned lifecycle: ${scenario}`,async()=>{
  const agy=scenario.startsWith('agy-');
  const emptyReason={'agy-denied':'PERMISSION_DENIED','agy-cancelled':'PERMISSION_CANCELLED','agy-empty':'EMPTY_RESPONSE',
    'agy-foreign':'EMPTY_RESPONSE','agy-outside':'EMPTY_RESPONSE','agy-noproof':'EMPTY_RESPONSE','agy-mixed':'PERMISSION_CANCELLED'}[scenario];
  const home=await mkdtemp(path.join(os.tmpdir(),'dsh-owned-turn-'));
  const original=os.homedir;os.homedir=()=>home;
  try {
    const RUNTIME_URL=resolveAcpxPaths().runtimeUrl;
    const native=await loadOwnedTurnRuntime(RUNTIME_URL);
    const storage=await import(new URL('./ipc-CyhxsuDZ.js',RUNTIME_URL));
    const registry=await import(new URL('./agent-registry-CxpAF3nI.js',RUNTIME_URL));
    const calls=[],states=new Map(),modes=[],modeControls=[],promptChoices=[];let client,finishPrompt,closeCalls=0,clientOptions,turnOptions,rejectMode=false;
    const controller=new AbortController();
    const config=(model='default',effort='low')=>[
      {id:'model',name:'Model',type:'select',category:'model',currentValue:model,options:[{value:'default',name:'Default'},{value:'wanted',name:'Wanted'}]},
      {id:agy?'thought_level':'reasoning_effort',name:'Effort',type:'select',category:'thought_level',currentValue:effort,
        options:agy && model==='default' && scenario!=='agy-effort-only' ? [{value:'low',name:'Low'}] : [{value:'low',name:'Low'},{value:'high',name:'High'}]},
    ];
    class MockClient {
      constructor(options){clientOptions=options;client=this;this.alive=false;this.model='default';this.effort='low';this.initializeResult={protocolVersion:1,agentCapabilities:{}};}
      async start(){
        calls.push('start');
        if(['resume-start','configure-start'].includes(scenario) && calls.filter(v=>v==='start').length===2){
          this.exit={exitCode:1,signal:null,exitedAt:new Date().toISOString(),reason:'process_exit'};
          throw new storage.Bt({agentCommand:'PRIVATE',exitCode:1});
        }
        if(states.size && scenario==='agy-resume-startup')
          throw new storage.Bt({agentCommand:'PRIVATE',exitCode:1,stderrSummary:'PRIVATE '+home});
        this.alive=true;
      }
      async createSession(){calls.push('create');if(scenario==='create-failure')throw Error('PRIVATE backend failure');this.id=`native-${states.size+1}`;states.set(this.id,{rollout:false});return {sessionId:this.id,agentSessionId:this.id,configOptions:config(),configOptionsPresent:true};}
      hasReusableSession(id){return this.alive&&id===this.id;}
      async setSessionModel(id,value){
        assert.equal(this.alive,true);calls.push('model');
        if(scenario==='agy-no-ack' || (this.resumed && scenario==='agy-resume-model'))return {};
        if(this.resumed && scenario==='agy-resume-replay')throw Error('PRIVATE '+home+' '+id);
        if(scenario==='agy-rejected')throw Object.assign(Error('PRIVATE rejected'),{code:-32602});
        if(id==='native-1' && (scenario==='model-failure'||scenario.startsWith('rejection-')))throw Object.assign(Error('PRIVATE rejected'),{code:-32602});
        if(id==='native-1' && scenario==='unsupported-model')throw Object.assign(Error('PRIVATE rejected'),{code:'ACP_MODEL_UNSUPPORTED'});
        this.model=value;return {configOptions:config(this.model,this.effort),configOptionsPresent:true};
      }
      async setSessionConfigOption(id,key,value){
        if(key==='mode'){
          assert.ok(!agy && this.hasReusableSession(id));
          modeControls.push(value);
          if(rejectMode)return {};
          this.mode=value;
          return {configOptions:[...config(this.model,this.effort),{id:key,type:'select',name:'Mode',category:key,currentValue:value,options:[{name:value,value}]}]};
        }
        assert.equal(this.alive,true);calls.push('effort');
        assert.equal(key,agy?'thought_level':'reasoning_effort');
        if(this.resumed && scenario==='agy-resume-effort')return {};
        if(scenario==='agy-model-drift'||(scenario==='effort-drift' && this.resumed))return {configOptions:config('default',value)};
        if(id==='native-1' && ['effort-failure','partial-failure'].includes(scenario))throw Object.assign(Error('PRIVATE rejected'),{acp:{code:-32602}});
        this.effort=value;return {configOptions:config(this.model,this.effort),configOptionsPresent:true};
      }
      getAgentLifecycleSnapshot(){return {running:this.alive,lastExit:this.exit,pid:this.alive?process.pid:undefined};}
      getPermissionStats(){
        // Old totals (including a denial) are NOT this turn's evidence.
        const denied=1+Number(calls.includes('prompt') && ['native-denied','native-tail-mismatch','agy-denied','agy-answered','agy-foreign','agy-outside','agy-noproof','agy-mixed'].includes(scenario));
        const cancelled=Number(calls.includes('prompt') && ['agy-cancelled','agy-mixed'].includes(scenario));
        return {requested:denied+cancelled,approved:0,denied,cancelled};
      }
      updateRuntimeOptions(options){turnOptions=options;}
      setEventHandlers(handlers){this.handlers=handlers;}
      clearEventHandlers(){this.handlers=null;}
      hasActivePrompt(){return false;}
      hasUnresolvedPrompt(){return false;}
      async cancelActivePrompt(){calls.push('cancel');if(finishPrompt)finishPrompt({stopReason:'cancelled'});}
      async close(){
        if(['close-failure','rejection-close-failure'].includes(scenario)||scenario==='close-once-failure'&&++closeCalls===1 ||
          this.resumed && scenario==='codex-configure-close')throw Error('PRIVATE close failure');
        if(this.alive)calls.push('close');
        if(!(this.resumed && scenario==='codex-configure-live'))this.alive=false;
      }
      supportsResumeSession(){return true;}
      async resumeSession(id){
        this.resumed=true;calls.push('resume');
        if(scenario==='agy-resume-error')throw Error('PRIVATE '+home+' '+id);
        if(!states.get(id)?.rollout)throw Object.assign(Error('no rollout'),{code:-32603});
        this.id=id;
        if(scenario==='agy-resume-default')return {sessionId:id,agentSessionId:id};
        const options=config();
        if(scenario==='codex-saved-mode')options.push({id:'mode',type:'select',name:'Mode',category:'mode',currentValue:'read-only',
          options:['read-only','workspace-write'].map(value=>({value,name:value}))});
        return {sessionId:id,agentSessionId:scenario==='agy-wrong-agent'?'different-agent':id,
          configOptions:options,models:native.q({config_options:options}),configOptionsPresent:true};
      }
      async prompt(id,prompt,written){
        if(!agy){assert.ok(this.mode);modes.push(this.mode);}
        calls.push('prompt');assert.equal(this.alive,true);
        promptChoices.push([this.model,this.effort]);
        if(id==='native-1'&&!['agy-default','agy-resume-default'].includes(scenario))
          assert.deepEqual(promptChoices.at(-1),[scenario==='agy-effort-only'?'default':'wanted',scenario==='agy-resume-model'?'low':'high']);
        states.get(id).rollout=true;
        const wire=(direction,body)=>{
          const message={jsonrpc:'2.0',...body};
          this.handlers.onAcpOutputMessage(direction,message);this.handlers.onAcpMessage(direction,message);
        };
        const update=(sessionId,body,direction='inbound')=>wire(direction,{method:'session/update',params:{sessionId,update:body}});
        const secret={sessionUpdate:'agent_message_chunk',content:{type:'text',text:'PRIVATE'}};
        const permission=(sessionId,rpcId,cancelled=false)=>{
          wire('inbound',{id:rpcId,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'operation',kind:'execute',status:'pending',rawInput:'PRIVATE'},options:[{kind:'reject_once',optionId:'deny'}]}});
          wire('outbound',{id:rpcId,result:{outcome:cancelled?{outcome:'cancelled'}:{outcome:'selected',optionId:'deny'}}});
        };
        update(id,secret);
        wire('outbound',{id:4,method:'session/prompt',params:{sessionId:id,prompt:[{type:'text',text:prompt}]}});
        update(id,secret);
        if(scenario==='agy-outside')permission(id,'before');
        written?.();
        if(scenario==='codex-auth-after-write')throw Object.assign(Error('PRIVATE native auth'),{code:'AUTH_REQUIRED'});
        if(scenario==='codex-rpc-auth')throw Object.assign(Error('PRIVATE'),{code:-32000,data:{authRequired:true}});
        if(scenario==='codex-disconnect')throw new storage.Rt('PRIVATE',1,null);
        if(scenario==='codex-private-error')throw Object.assign(Error('PRIVATE'),{detailCode:'PRIVATE',cause:{code:'AUTH_REQUIRED'}});
        const record=(await storage.F(registry.S(['fake-native']).agentCommand)).find(r=>r.acpSessionId===id);
        assert.equal((await api.readConfigState(record)).state,this.resumed?'confirmed':'pending');
        if(scenario==='codex-journal'){
          // Fail the real ACPX writer after prompt admission, only inside this fixture.
          const file=storage._t(record.acpxRecordId);
          assert.ok(file.startsWith(home+path.sep));
          await unlink(file);
          await mkdir(file);
        }
        if(scenario==='cancel'){setImmediate(()=>controller.abort());return new Promise(r=>{finishPrompt=r;});}
        if(['agy-denied','agy-answered'].includes(scenario))permission(id,'1');
        if(['agy-foreign','agy-mixed'].includes(scenario))permission('foreign','1');
        if(['agy-cancelled','agy-mixed'].includes(scenario))permission(id,'2',true);
        wire('inbound',{method:'session/update',_meta:{visibility:'private'},params:{sessionId:id,update:secret}});
        wire('inbound',{method:'session/update',params:{sessionId:id,_meta:{vendor:{hidden:true}},update:secret}});
        update('foreign',secret);update(undefined,secret);update(id,secret,'outbound');
        for(const _meta of [{origin:'analysis'},{kind:'reasoning'},{source:' think '},{visibility:'private'}])update(id,{...secret,_meta});
        update(id,{...secret,content:{...secret.content,_meta:{source:'private'}}});
        update('foreign',{sessionUpdate:'tool_call',toolCallId:'foreign',kind:'execute',status:'failed'});
        update(id,{sessionUpdate:'tool_call',toolCallId:'PRIVATE',_meta:{kind:'analysis'},kind:'execute',status:'pending'});
        update(id,{sessionUpdate:'tool_call_update',toolCallId:'PRIVATE',status:'failed'});
        const answer=emptyReason?' \r\n':scenario.startsWith('backend-')?"The 'wanted' model is not supported when using Codex with a ChatGPT account.":'public answer';
        for(const [sessionUpdate,text] of [['agent_thought_chunk','PRIVATE'],['agent_message_chunk',answer]]){
          const params={sessionId:id,update:{sessionUpdate,content:{type:'text',text}}};
          const message={jsonrpc:'2.0',method:'session/update',params};
          this.handlers.onAcpMessage('inbound',message);this.handlers.onAcpOutputMessage('inbound',message);this.handlers.onSessionUpdate(params);
        }
        if(scenario.startsWith('native-') && (!this.resumed || scenario==='native-resume-io')){
          if(scenario==='native-denied'||scenario==='native-tail-mismatch')permission(id,'deny-request');
          if(scenario==='native-denied'){
            update(id,{sessionUpdate:'tool_call',toolCallId:'exec',kind:'execute',status:'pending'});
            update(id,{sessionUpdate:'tool_call_update',toolCallId:'exec',status:'failed',
              _meta:{terminal_output_delta:{data:'CreateProcessAsUserW failed: 5 PRIVATE'}}});
          }
          if(scenario!=='native-no-rpc')wire('inbound',{id:4,result:{stopReason:'cancelled'}});
          return {stopReason:'cancelled'};
        }
        wire('inbound',{id:4,result:{stopReason:'end_turn'}});
        update(id,secret);
        if(scenario==='agy-outside')permission(id,'after');
        return {stopReason:'end_turn'};
      }
    }
    const engine={...native,J:MockClient};
    const api=await loadConfigureRuntime(engine);
    if(scenario==='marker-failure'){const write=api.writeConfigState;api.writeConfigState=async(r,s)=>{if(!r.acpxRecordId.startsWith('ensure:'))throw Error('PRIVATE disk failure');return write(r,s);};}
    const deps={engine,api,normalizeArgv:registry.S,canonical:storage.U,
      findExact:scope=>strictFindExact(storage,scope),send:sharedSend};
    const events=[];const args={backend:'codex',signal:controller.signal,cwd:home,session:'fresh',argv:['fake-native'],prompt:'real user prompt',requestId:'stable-request',permissions:'deny-all',executionConfig:{model:'wanted',reasoningEffort:'high'},onEvents:async batch=>events.push(...batch)};
    const send=(input=args)=>configuredFirstTurn(input,()=>assert.fail('must not attempt resume of rejected native'),deps);
    const followCli=async argv=>({rows:argv.includes('config')?[{agents:{[args.backend]:{argv:args.argv}}}]:
      await storage.F(registry.S(args.argv).agentCommand)});
    const follow=(requestId,permissions)=>run({...args,action:'send',autoEnsure:false,executionConfig:undefined,requestId,permissions},
      followCli,{turnRuntime:deps,saveTrace:async()=>{}});
    if(['resume-start','configure-start','resume-stale','configure-readback','effort-drift','bound-controls'].includes(scenario)){
      const first=await send();
      const record=await api.readRecord(first.recordId);
      const configure=()=>configureBoundSession({...args,record,reasoning_effort:'low',checkIdle:async()=> 'idle'},deps);
      const control=action=>run({backend:args.backend,cwd:home,session:args.session,action},
        argv=>argv.includes('config')?followCli(argv):{rows:[record]},{turnRuntime:deps});
      const locked=async()=> (await readdir(storage.gt())).includes(path.basename(storage.vt(first.recordId)));
      if(scenario==='bound-controls'){
        const argv=args.argv;
        args.argv=['other-launcher'];
        await assert.rejects(control('close'),{code:'SESSION_MISMATCH'});
        assert.ok(!(await api.readRecord(first.recordId)).closed);
        args.argv=argv;
        await control('ensure');
        await control('close');
        assert.equal((await api.readRecord(first.recordId)).closed,true);
        for(const action of ['close','ensure'])await assert.rejects(control(action),{code:'SESSION_MISMATCH'});
        await assert.rejects(follow('retired','approve-reads'),{code:'SESSION_MISMATCH'});
      }else if(['resume-start','configure-start'].includes(scenario)){
        await assert.rejects(scenario==='configure-start'?configure():follow('before-send','approve-writes'),{code:'AGENT_STARTUP_FAILED'});
        assert.deepEqual(await api.readRecord(first.recordId),record);
        assert.equal(await locked(),false);
        const next=await follow('after-repair','approve-reads');
        assert.equal(next.nativeSessionId,first.nativeSessionId);
        const current=await api.readRecord(first.recordId);
        assert.deepEqual(current.messages.slice(0,record.messages.length),record.messages);
        assert.equal(current.lastRequestId,'after-repair');
      }else if(scenario==='effort-drift'){
        await assert.rejects(configure(),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
        assert.equal((await api.readConfigState(record)).state,'unknown');
      }else{
        const write=api.writeRecord, read=api.readRecord;
        let final=false;
        api.writeRecord=async r=>{
          final=client.resumed && !client.alive;
          return write(final && scenario==='resume-stale'?{...r,pid:1234}:r);
        };
        api.readRecord=async id=>{
          if(final && scenario==='configure-readback')throw Object.assign(Error('readback'),{code:'EIO'});
          return read(id);
        };
        if(scenario==='resume-stale')await assert.rejects(follow('write','approve-writes'),{code:'CLEANUP_FAILED'});
        else await assert.rejects(configure(),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
        api.readRecord=read;
        assert.equal(await locked(),true);
        for(const action of ['ensure','close'])await assert.rejects(control(action));
        await assert.rejects(follow('blocked','approve-reads'));
        await assert.rejects(configure());
      }
      assert.equal(calls.filter(x=>x==='create').length,1);
      assert.equal(calls.filter(x=>x==='prompt').length,['resume-start','configure-start','resume-stale'].includes(scenario)?2:1);
      if(scenario==='bound-controls'){
        const ensure=()=>run({backend:args.backend,cwd:home,session:'not-yet-started',action:'ensure'},followCli,{turnRuntime:deps});
        const [created]=(await ensure()).rows;
        const [same]=(await ensure()).rows;
        assert.equal(created.created,true);
        assert.equal(same.created,false);
        assert.equal(same.acpxSessionId,created.acpxSessionId);
        assert.equal(calls.filter(x=>x==='create').length,2);
        assert.equal(calls.filter(x=>x==='prompt').length,1);
      }
      return;
    }
    if(['codex-journal','codex-auth-after-write','codex-rpc-auth','codex-disconnect','codex-private-error'].includes(scenario)){
      let nativeFailure;
      deps.send=async(...params)=>{
        try{return await sharedSend(...params);}catch(error){nativeFailure=error;throw error;}
      };
      await assert.rejects(send(),error=>{
        assert.equal(error.code,scenario==='codex-disconnect'?'AGENT_DISCONNECTED':'SESSION_OUTCOME_UNKNOWN');
        if(scenario==='codex-journal'){
          assert.equal(nativeFailure.detailCode,'SESSION_JOURNAL_WRITE_FAILED');
          assert.equal(error.details.causeCode,nativeFailure.detailCode);
        } else assert.equal(error.details.causeCode,['codex-auth-after-write','codex-rpc-auth'].includes(scenario)?'AUTH_REQUIRED':undefined);
        assert.equal(error.details.phase,undefined);
        assert.doesNotMatch(JSON.stringify(serializeError(error)),/PRIVATE|CONFIGURATION_/);
        return true;
      });
      if(scenario==='codex-rpc-auth'){
        assert.equal(nativeFailure.code,-32000);
        assert.equal(nativeFailure.detailCode,undefined);
        assert.equal(nativeFailure.normalizedOutputError.detailCode,'AUTH_REQUIRED');
      }
      if(scenario==='codex-disconnect'){
        assert.equal(nativeFailure.code,undefined);
        assert.equal(nativeFailure.detailCode,'AGENT_DISCONNECTED');
      }
      const [record]=await storage.F(registry.S(args.argv).agentCommand);
      assert.equal(record.lastRequestId,args.requestId);
      assert.equal((await api.readConfigState(record)).state,'unknown');
      await assert.rejects(follow('blocked','approve-reads'),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
      assert.equal(calls.filter(c=>c==='prompt').length,1);
      return;
    }
    if(scenario.startsWith('codex-configure-')){
      const result=await send();
      const record=await api.readRecord(result.recordId);
      const write=api.writeRecord;
      api.writeRecord=async current=>{
        if(scenario==='codex-configure-stale' && current.pid==null)return;
        if(scenario==='codex-configure-write' && current.pid==null)
          throw Object.assign(Error('PRIVATE '+home),{code:'EIO'});
        return write(current);
      };
      await assert.rejects(configureBoundSession({...args,record,model:'default',reasoning_effort:'low',checkIdle:async()=> 'idle'},deps),error=>{
        assert.equal(error.code,'CONFIGURATION_OUTCOME_UNKNOWN');
        assert.equal(error.details.phase,'persist');
        if(scenario==='codex-configure-write')assert.equal(error.details.causeCode,'EIO');
        assert.doesNotMatch(JSON.stringify(serializeError(error)),/PRIVATE/);
        return true;
      });
      const current=await api.readRecord(result.recordId);
      assert.equal(current.pid,process.pid);
      assert.deepEqual(current.messages,record.messages);
      assert.equal((await api.readConfigState(current)).state,'unknown');
      assert.ok((await readdir(storage.gt())).includes(path.basename(storage.vt(result.recordId))));
      const lease=createHash('sha256').update(result.recordId).digest('hex').slice(0,24)+'.lock.guard';
      assert.ok((await readdir(path.join(home,'.acpx','queues'))).includes(lease));
      assert.equal(calls.filter(c=>c==='prompt').length,1);
      return;
    }
    if(scenario==='codex-mode-witness'){
      rejectMode=true;
      await assert.rejects(send(),{code:'CODEX_MODE_UNCONFIRMED'});
      const [record]=await storage.F(registry.S(args.argv).agentCommand);
      const witness=await api.readConfigState(record);
      assert.deepEqual(witness.acknowledged,['model','reasoning_effort']);
      rejectMode=false;
      for(const acknowledged of [[],['model'],['reasoning_effort','model']]){
        await api.writeConfigState(record,{...witness,acknowledged});
        await assert.rejects(send({...args,requestId:'corrected'}),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
      }
      assert.equal(calls.filter(c=>c==='create').length,1);
      assert.equal(calls.includes('prompt'),false);
      return;
    }
    if(scenario==='codex-saved-mode'||scenario==='codex-history-proof'){
      const result=await send({...args,permissions:'approve-writes'});
      const first=await api.readRecord(result.recordId);
      const configure=async()=>strictConfigure({...args,record:await api.readRecord(result.recordId),reasoning_effort:'high',checkIdle:async()=> 'idle'},deps);
      if(scenario==='codex-history-proof'){
        for(const patch of [{lastAgentExitSignal:'SIGKILL'},{lastAgentExitCode:5},{lastSeq:first.lastSeq+1}]){
          await api.writeRecord({...first,...patch});
          await assert.rejects(follow('unsafe','approve-reads'),{code:'SESSION_OUTCOME_UNKNOWN'});
        }
        await api.writeRecord(first);
        const verify=api.verifyRetiredTurn;
        api.verifyRetiredTurn=async()=>{throw Object.assign(Error('PRIVATE journal'),{code:'EIO'});};
        await assert.rejects(follow('read-error','approve-reads'),error=>
          error.code==='SESSION_OUTCOME_UNKNOWN'&&!JSON.stringify(serializeError(error)).includes('PRIVATE'));
        api.verifyRetiredTurn=verify;
        const file=storage._t(first.acpxRecordId);
        const journal=await readFile(file,'utf8');
        const other=journal.replaceAll('"request_id":"stable-request"','"request_id":"other-valid"');
        assert.notEqual(other,journal);
        await writeFile(file,other);
        const tail=await api.readTail(first);
        assert.equal(tail.activeAnchored,true);
        assert.equal(tail.messageSequence,first.lastSeq);
        assert.equal(await api.verifyRetiredTurn(first,tail),false);
        await assert.rejects(follow('next','approve-reads'),{code:'SESSION_OUTCOME_UNKNOWN'});
        await assert.rejects(configure(),{code:'SESSION_OUTCOME_UNKNOWN'});
        assert.equal(await readFile(file,'utf8'),other);
        assert.deepEqual((await api.readRecord(first.acpxRecordId)).messages,first.messages);
        assert.equal(calls.includes('resume'),false);
        assert.equal(calls.filter(c=>c==='prompt').length,1);
        return;
      }
      const savePreference=async()=>{
        const record=await api.readRecord(first.acpxRecordId);
        record.acpx.desired_mode_id='workspace-write';
        record.acpx.desired_config_options.mode='workspace-write';
        await api.writeRecord(record);
      };
      await savePreference();
      const result2=await follow('review','approve-reads');
      assert.equal(result2.nativeSessionId,result.nativeSessionId);
      const continued=await api.readRecord(result.recordId);
      await savePreference();
      const configured=await configure();
      for(const record of [continued,configured]){
        assert.equal(record.acpx.desired_mode_id,undefined);
        assert.deepEqual(record.acpx.desired_config_options,{reasoning_effort:'high'});
        assert.equal(record.acpx.session_options.model,'wanted');
        assert.deepEqual(record.messages.slice(0,first.messages.length),first.messages);
      }
      assert.deepEqual(modeControls,['workspace-write','read-only']);
      assert.deepEqual(modes,modeControls);
      assert.equal((await api.readConfigState(configured)).state,'confirmed');
      return;
    }
    if(agy){
      args.backend='antigravity';
      if(scenario.startsWith('agy-resume-')){
        if(scenario==='agy-resume-model')args.executionConfig={model:'wanted'};
        if(scenario==='agy-resume-default')args.executionConfig=undefined;
        const first=await send({...args,permissions:'approve-reads'});
        const before=await api.readRecord(first.recordId);
        const file=storage._t(first.recordId),journal=await readFile(file,'utf8');
        if(scenario==='agy-resume-unknown'){
          const connect=api.connectAndLoadSession;
          api.connectAndLoadSession=async options=>{
            await connect(options);
            throw Object.assign(Error('PRIVATE '+home),{code:'PRIVATE',details:{native:first.nativeSessionId}});
          };
        }
        const code={'agy-resume-unknown':'SESSION_STATUS_UNKNOWN','agy-resume-error':'SESSION_RESUME_REQUIRED','agy-resume-replay':'CONFIGURATION_OUTCOME_UNKNOWN',
          'agy-resume-startup':'AGENT_STARTUP_FAILED'}[scenario]??'CONFIGURATION_MISMATCH';
        await assert.rejects(follow('must-not-send','approve-writes'),error=>{
          assert.equal(error.code,code);
          if(scenario==='agy-resume-replay')
            assert.deepEqual(error.details,{causeCode:'SESSION_MODEL_REPLAY_FAILED',phase:'resume',acknowledged:[]});
          assert.doesNotMatch(JSON.stringify(serializeError(error)),/PRIVATE|native-1|dsh-owned-turn/);
          return true;
        });
        assert.equal(client.alive,false);
        assert.equal(calls.filter(c=>c==='create').length,1);
        assert.equal(calls.filter(c=>c==='prompt').length,1);
        if(scenario==='agy-resume-model')assert.deepEqual(calls.slice(-4),['start','resume','model','close']);
        if(scenario==='agy-resume-effort')assert.deepEqual(calls.slice(-5),['start','resume','model','effort','close']);
        assert.equal(await readFile(file,'utf8'),journal);
        const after=await api.readRecord(first.recordId);
        for(const field of ['messages','acpSessionId','agentSessionId','lastRequestId','acpx'])assert.deepEqual(after[field],before[field]);
        return;
      }
      if(scenario==='agy-resume'||scenario==='agy-wrong-agent'){
        const result=await send({...args,permissions:'approve-reads'});
        const first=await api.readRecord(result.recordId);
        const file=storage._t(first.acpxRecordId);
        const journal=await readFile(file,'utf8');
        if(scenario==='agy-wrong-agent'){
          await assert.rejects(follow('wrong-agent','approve-writes'),{code:'SESSION_MISMATCH'});
          assert.deepEqual(calls.slice(6),['start','resume','close']);
          assert.equal(await readFile(file,'utf8'),journal);
          const after=await api.readRecord(result.recordId);
          assert.deepEqual(after.messages,first.messages);
          assert.equal(after.agentSessionId,first.agentSessionId);
          await assert.rejects(strictConfigure({...args,record:after,reasoning_effort:'high',checkIdle:async()=> 'idle'},deps),
            error=>error.code==='CONFIGURATION_OUTCOME_UNKNOWN' && error.details.causeCode==='SESSION_MISMATCH');
          assert.deepEqual(calls.slice(9),['start','resume','close']);
          assert.equal((await api.readRecord(result.recordId)).agentSessionId,first.agentSessionId);
          return;
        }
        const queueDir=path.join(home,'.acpx','queues');
        const lease=path.join(queueDir,createHash('sha256').update(result.recordId).digest('hex').slice(0,24)+'.lock');
        await writeFile(lease,'busy');
        await assert.rejects(follow('busy','approve-writes'),{code:'SESSION_STATUS_UNKNOWN'});
        assert.equal(await readFile(lease,'utf8'),'busy');
        assert.equal(calls.includes('resume'),false);
        await unlink(lease);
        for(const [request,permissions] of [['edit','approve-writes'],['review','approve-reads']]){
          const continued=await follow(request,permissions);
          assert.equal(continued.nativeSessionId,first.acpSessionId);
          assert.equal(continued.agentSessionId,first.agentSessionId);
          assert.equal(continued.recordId,first.acpxRecordId);
          assert.deepEqual(continued.reportedSelection,{model:'wanted',reasoningEffort:'high'});
          for(const opts of [clientOptions,turnOptions]){
            assert.equal(opts.permissionMode,'approve-reads');
            assert.deepEqual(opts.permissionPolicy?.autoApprove,permissions==='approve-writes'?['read','search','edit','delete','move']:undefined);
          }
          const after=await api.readRecord(result.recordId);
          assert.equal(after.lastRequestId,request);
          assert.deepEqual(after.messages.slice(0,first.messages.length),first.messages);
          assert.ok(after.messages.length>first.messages.length);
        }
        assert.equal(calls.filter(c=>c==='create').length,1);
        assert.equal(calls.filter(c=>c==='prompt').length,3);
        return;
      }
      if(scenario==='agy-default'){
        const plain={...args,executionConfig:undefined,permissions:'approve-reads'};
        const result=await send(plain);
        assert.equal(result.text,'public answer');
        assert.deepEqual(promptChoices,[['default','low']]);
        assert.deepEqual(calls,['start','create','prompt','close']);
        assert.equal(await configuredFirstTurn({...plain,autoEnsure:false},async r=>r.acpSessionId,deps),result.nativeSessionId);
        assert.equal(clientOptions.permissionMode,'approve-reads');
        assert.equal(turnOptions.permissionPolicy,undefined);
        const continued=await follow('default-resume','approve-writes');
        assert.equal(continued.nativeSessionId,result.nativeSessionId);
        assert.deepEqual(promptChoices,[['default','low'],['default','low']]);
        assert.deepEqual(calls.slice(4),['start','resume','prompt','close']);
        assert.deepEqual(turnOptions.permissionPolicy.autoApprove,['read','search','edit','delete','move']);
        return;
      }
      if(scenario==='agy-existing-only'){
        await assert.rejects(send({...args,autoEnsure:false}),{code:'SESSION_MISMATCH'});
        assert.deepEqual(calls,[]);
        assert.equal((await storage.F(registry.S(args.argv).agentCommand)).length,0);
        return;
      }
      if(scenario==='agy-effort-only'){
        args.executionConfig={reasoningEffort:'high'};
        args.permissions='approve-writes';
      }
      if(scenario==='agy-unadvertised-effort')args.executionConfig={model:'wanted',reasoningEffort:'unadvertised'};
      if(!emptyReason&&!['agy-success','agy-effort-only','agy-answered'].includes(scenario)){
        const code=scenario==='agy-rejected'?'CONFIGURATION_FAILED':'CONFIGURATION_OUTCOME_UNKNOWN';
        await assert.rejects(send(),e=>e.code===code&&!JSON.stringify(serializeError(e)).includes('PRIVATE'));
        assert.deepEqual(calls,['start','create','model',...(scenario==='agy-model-drift'?['effort']:[]),'close']);
        const before=calls.length;
        await assert.rejects(send({...args,requestId:'other',executionConfig:{model:'default'}}),{code});
        assert.equal(calls.length,before,'a rejected or unknown AGY first turn never recreates the session');
        return;
      }
      const result=await send();
      if(scenario==='agy-effort-only'){
        for(const options of [clientOptions,turnOptions]){
          assert.equal(options.permissionMode,'approve-reads');
          assert.equal(options.nonInteractivePermissions,'deny');
          assert.deepEqual(options.permissionPolicy.autoApprove,['read','search','edit','delete','move']);
          assert.equal(options.permissionPolicy.defaultAction,'deny');
        }
        // Exercise the pinned resolver in memory. Never start this client or
        // dispatch a tool. A misleading title must not authorize execution.
        const resolver=new native.J(clientOptions);
        const decision=async (kind,title)=> (await resolver.resolvePermissionRequestFromMode({
          sessionId:'offline',toolCall:{toolCallId:'mock',kind,title},
          options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}],
        },{signal:controller.signal})).outcome.optionId;
        for(const kind of ['read','search','edit','delete','move'])assert.equal(await decision(kind,'File'), 'yes');
        for(const kind of ['execute','fetch','switch_mode','other'])assert.equal(await decision(kind,'Edit'), 'no');
        assert.equal(await decision('unknown','Unknown'), 'no');
      }
      assert.deepEqual(calls,['start','create',...(scenario==='agy-effort-only'?[]:['model']),'effort','prompt','close']);
      assert.equal(result.ok,true);assert.equal(result.stopReason,'end_turn');
      assert.equal(result.text,emptyReason?' \r\n':'public answer');
      assert.equal(result.taskFailure,emptyReason);
      assert.equal('taskFailure' in result,!!emptyReason);
      assert.doesNotMatch(JSON.stringify([result,events]),/permissionStats|PRIVATE|foreign/);
      assert.equal(result.model,args.executionConfig.model??'default');
      assert.equal(result.nativeSessionId,'native-1');
      const first=await api.readRecord(result.recordId);
      assert.deepEqual(first.acpx.desired_config_options,{thought_level:'high'});
      assert.equal((await api.readTail(first)).activeAnchored,true);
      assert.equal((await api.readConfigState(first)).state,'confirmed');
      assert.equal(await configuredFirstTurn({...args,autoEnsure:false},async r=>r.acpSessionId,deps),'native-1');
      if(scenario!=='agy-success')return;
      const switched=await strictConfigure({...args,record:first,model:'default',reasoning_effort:'low',checkIdle:async()=> 'idle'},deps);
      assert.equal(switched.acpSessionId,'native-1');assert.deepEqual(switched.messages,first.messages);
      assert.equal(switched.acpx.session_options.model,'default');assert.deepEqual(switched.acpx.desired_config_options,{thought_level:'low'});
      assert.deepEqual(calls.slice(6),['start','resume','model','effort','close']);
      for(const replacement of [undefined,{...first,acpSessionId:'other-native'},{...first,acpxRecordId:'other-record'}]){
        await assert.rejects(configuredFirstTurn(args,()=>assert.fail('must not route replacement'),{...deps,findExact:async()=>replacement}),{code:'SESSION_MISMATCH'});
      }
      assert.equal(calls.filter(c=>c==='create').length,1);
      return;
    }
    if(scenario.startsWith('native-')){
      args.permissions='approve-writes';
      if(scenario==='native-tail-mismatch')api.verifyRetiredTurn=async()=>false;
      if(scenario==='native-tail-mismatch'||scenario==='native-no-rpc'){
        await assert.rejects(send(),{code:scenario==='native-tail-mismatch'?'SESSION_OUTCOME_UNKNOWN':'TURN_INCOMPLETE'});
        await assert.rejects(send({...args,requestId:'different'}));
        assert.equal(calls.filter(c=>c==='prompt').length,1);
        return;
      }
      const stopped=await send();
      assert.equal(stopped.ok,false);
      assert.deepEqual(stopped.error.details,scenario==='native-denied'?{causeCode:'WINDOWS_PROCESS_DENIED'}:undefined);
      assert.equal(stopped.error.code,scenario==='native-denied'?'TURN_CANCELLED_AFTER_DENIAL':'TURN_CANCELLED');
      assert.equal(stopped.text,'');
      assert.ok(events.some(e=>e.text==='public answer'));
      const record=await api.readRecord(stopped.recordId);
      assert.equal((await api.readConfigState(record)).state,'confirmed');
      assert.equal(record.lastRequestId,'stable-request');
      if(scenario==='native-denied'){
        // A normal SIGTERM after an acknowledged stop still permits an
        // explicit settings change under both original identity locks.
        Object.assign(record,{lastAgentExitAt:new Date().toISOString(),lastAgentExitSignal:'SIGTERM',lastAgentDisconnectReason:'process_exit'});
        await api.writeRecord(record);
        await strictConfigure({...args,record,model:'wanted',reasoning_effort:'high',checkIdle:async()=> 'retired'},deps);
        assert.equal((await api.readConfigState(record)).cancelledRequestId,args.requestId);
      }
      const next={...args,requestId:'follow-up',permissions:'approve-reads',executionConfig:undefined};
      const resume=()=>configuredFirstTurn(next,found=>resumeBoundTurn({...next,record:found},{},deps),deps);
      if(scenario==='native-cancelled'){
        const previous=await api.readConfigState(record);
        await api.writeConfigState(record,{...previous,cancelledRequestId:'other-request'});
        await assert.rejects(resume(),{code:'SESSION_OUTCOME_UNKNOWN'});
        assert.equal(calls.includes('resume'),false);
        await api.writeConfigState(record,previous);
      }
      if(scenario==='native-resume-io'){
        const verify=api.verifyRetiredTurn;
        api.verifyRetiredTurn=async (r,...rest)=>{
          if(r.lastRequestId===next.requestId)throw Object.assign(Error('PRIVATE'),{code:'EIO'});
          return verify(r,...rest);
        };
        await assert.rejects(resume(),{code:'SESSION_OUTCOME_UNKNOWN'});
        assert.equal((await api.readConfigState(record)).state,'unknown');
        await assert.rejects(resume(),{code:'SESSION_LOCKED'});
        assert.equal(calls.filter(c=>c==='prompt').length,2);
        return;
      }
      const resumed=await resume();
      assert.equal(resumed.nativeSessionId,stopped.nativeSessionId);
      assert.deepEqual(modes,['workspace-write','read-only']);
      assert.equal(calls.filter(c=>c==='create').length,1);
      const saved=await api.readRecord(record.acpxRecordId);
      assert.equal(saved.lastRequestId,'follow-up');
      assert.ok(saved.messages.length>record.messages.length);
      assert.deepEqual(saved.messages.slice(0,record.messages.length),record.messages);
      return;
    }
    if(scenario.startsWith('backend-')){
      if(scenario==='backend-tail-mismatch')api.verifyRetiredTurn=async()=>false;
      if(scenario==='backend-uncertain')deps.send=async(a,options)=>{
        try{return await sharedSend(a,options);}catch(error){delete error.details.confirmedBackendRejection;throw error;}
      };
      const certain=scenario==='backend-rejected';
      await assert.rejects(send(),error=>{
        assert.deepEqual(error.reportedSelection,certain?{model:'wanted',reasoningEffort:'high'}:undefined);
        return error.code===(certain?'MODEL_UNSUPPORTED':scenario==='backend-uncertain'?'SESSION_OUTCOME_UNKNOWN':'CLEANUP_FAILED');
      });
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
      const expectedError=({'cancel':'ABORTED','close-failure':'CLEANUP_FAILED','close-once-failure':'CLEANUP_FAILED'})[scenario]??'CONFIGURATION_OUTCOME_UNKNOWN';
      await assert.rejects(configuredFirstTurn(args,()=>assert.fail('must remain new'),deps),e=>{assert.equal(e.code,expectedError);assert.equal(JSON.stringify(serializeError(e)).includes('PRIVATE'),false);return true;});
      if(['create-failure','model-failure','marker-failure'].includes(scenario))assert.equal(calls.includes('prompt'),false);
      const before=calls.length;
      await assert.rejects(configuredFirstTurn({...args,signal:undefined},()=>assert.fail('unknown cannot bypass blocker'),deps));
      assert.equal(calls.length,before,'unknown never retries native actions');
      const files=await readdir(storage.gt());
      if(scenario==='marker-failure')assert.equal(files.some(f=>/^[a-f0-9-]{36}\.json$/.test(f)),false,'no record is published when its blocker cannot persist');
      if(['close-failure','rejection-close-failure','backend-tail-mismatch','cancel','close-once-failure'].includes(scenario))assert.ok(files.some(f=>f.endsWith('.stream.lock')),'unconfirmed close retains ownership');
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
      turnRuntime:deps});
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
    const resume=async (permissions,requestId)=>resumeBoundTurn({...args,permissions,requestId,executionConfig:undefined,record:await api.readRecord(result.recordId)}, {}, deps);
    for(const [permissions,id] of [['approve-writes','edit'],['approve-reads','review']]){
      const resumed=await resume(permissions,id);
      assert.equal(resumed.nativeSessionId,result.nativeSessionId);
      assert.equal(resumed.text,'public answer');
      assert.equal((await api.readRecord(result.recordId)).lastRequestId,id);
    }
    assert.deepEqual(modes,['read-only','read-only','workspace-write','read-only']);
    const plain=await send({...args,session:'plain',executionConfig:undefined,permissions:'approve-reads',requestId:'plain'});
    assert.equal(plain.nativeSessionId,'native-3');
    assert.deepEqual(promptChoices.at(-1),['default','low']);
    assert.equal(modes.at(-1),'read-only');
    const history=(await api.readRecord(result.recordId)).messages;
    rejectMode=true;
    await assert.rejects(resume('approve-reads','refused'),{code:'CODEX_MODE_UNCONFIRMED'});
    await assert.rejects(send({...args,session:'unconfigured',executionConfig:undefined}),{code:'CODEX_MODE_UNCONFIRMED'});
    assert.equal((await api.readRecord(result.recordId)).lastRequestId,'review');
    assert.equal(calls.filter(c=>c==='prompt').length,5);
    assert.deepEqual((await api.readRecord(result.recordId)).messages,history);
    rejectMode=false;
    const creates=calls.filter(c=>c==='create').length;
    const continued=await resume('approve-reads','after-refusal');
    assert.equal(continued.nativeSessionId,result.nativeSessionId);
    assert.equal(continued.recordId,result.recordId);
    assert.equal(calls.filter(c=>c==='create').length,creates);
    const saved=await api.readRecord(result.recordId);
    assert.deepEqual(saved.messages.slice(0,history.length),history);
    assert.ok(saved.messages.length>history.length);
    for(const replacement of [undefined,{...saved,acpSessionId:'different'},{...saved,acpxRecordId:'different'}]){
      await assert.rejects(configuredFirstTurn({...args,executionConfig:undefined},()=>assert.fail('replaced history'),
        {...deps,findExact:async()=>replacement}),{code:'SESSION_MISMATCH'});
    }
    assert.equal(calls.filter(c=>c==='create').length,creates);
    for(const backend of ['codex','antigravity']){
      let scope,observed=0;
      const bindingApi={...api,readConfigState:async()=>scope,writeConfigState:async(r,state)=>{scope=state;}};
      const admit=found=>configuredFirstTurn({...args,backend,executionConfig:undefined},
        async r=>{assert.equal(scope.boundNativeSessionId,r.acpSessionId);observed++;},
        {...deps,api:bindingApi,findExact:async()=>found});
      await admit(saved);await admit(saved);
      for(const replacement of [undefined,...['acpxRecordId','acpSessionId','agentSessionId'].map(k=>({...saved,[k]:'changed'}))]){
        await assert.rejects(admit(replacement),{code:'SESSION_MISMATCH'});
      }
      assert.equal(observed,2);
    }
    const configureInput={...args,executionConfig:undefined,record:saved,model:'default',checkIdle:async()=>assert.fail('identity must be checked before control')};
    const replacement={...saved,acpSessionId:'changed'};
    for(const found of [undefined,replacement]){
      await assert.rejects(configureBoundSession({...configureInput,record:found??saved},{...deps,findExact:async()=>found}),{code:'SESSION_MISMATCH'});
    }
    await assert.rejects(configureBoundSession({...configureInput,record:replacement},deps),{code:'SESSION_MISMATCH'});
    const retryMode={...args,session:'unconfigured',executionConfig:undefined};
    await assert.rejects(send(retryMode),{code:'CODEX_MODE_UNCONFIRMED'});
    assert.equal(calls.filter(c=>c==='create').length,creates);
    const empty=await strictFindExact(storage,{agentCommand:registry.S(args.argv).agentCommand,cwd:home,name:retryMode.session});
    assert.equal((await api.readConfigState(empty)).phase,'configure_mode');
    assert.deepEqual(empty.messages,[]);
    await assert.rejects(configureBoundSession({...configureInput,session:retryMode.session,record:empty},deps),{code:'CONFIGURATION_FAILED'});
    const repaired=await send({...retryMode,requestId:'mode-repaired',permissions:'approve-reads'});
    assert.equal(repaired.recordId,empty.acpxRecordId);
    assert.equal(repaired.previousNativeSessionId,empty.acpSessionId);
    assert.notEqual(repaired.nativeSessionId,empty.acpSessionId);
    assert.ok(repaired.firstTurnInitialized);
    assert.equal(modes.at(-1),'read-only');
    rejectMode=true;
    const selectedFailure={...args,session:'mode-after-selection',permissions:'approve-writes'};
    await assert.rejects(send(selectedFailure),{code:'CODEX_MODE_UNCONFIRMED'});
    rejectMode=false;
    const retried=await send({...selectedFailure,requestId:'new-mode',executionConfig:undefined,permissions:'approve-reads'});
    assert.equal(retried.firstTurnInitialized,true);
    assert.deepEqual(promptChoices.at(-1),['wanted','high']);
    assert.equal(modes.at(-1),'read-only');
    const retriedRecord=await api.readRecord(retried.recordId);
    assert.equal(retriedRecord.acpx.current_model_id,'wanted');
    assert.equal((await api.readConfigState(retriedRecord)).state,'confirmed');
    assert.equal(calls.filter(c=>c==='prompt').length,8);
    await writeFile(path.join(storage.gt(),'broken.json'),'not json');
    await assert.rejects(strictFindExact(storage,{agentCommand:registry.S(['fake-native']).agentCommand,cwd:home,name:'other'}),{code:'SESSION_STATUS_UNKNOWN'});
  } finally {os.homedir=original;await rm(home,{recursive:true,force:true});}
});
