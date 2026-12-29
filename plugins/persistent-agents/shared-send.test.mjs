import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { sharedSend, strictConfigure, assertConfigurationReady, classifyExternalError, sanitizeEvent } from './shared-send.mjs';

const cwd = path.resolve('shared-send-mock-cwd');
const argv = ['node', 'configured adapter.mjs'];
const record = { schema: 'acpx.session.v1', acpxRecordId: 'record-1', acpSessionId: 'native-1',
  agentSessionId: 'agent-1', name: 'test', cwd, closed: false, agentArgv: argv,
  acpx: { current_model_id: 'chosen-model', session_options: { model: 'chosen-model' },
    desired_config_options: { effort: 'low' },
    config_options: [{ id: 'effort', category: 'thought_level', currentValue: 'low' }] } };
const input = { backend: 'codex', cwd, session: 'test', prompt: 'test prompt', timeout: 10,
  permissions: 'deny-all', record, argv };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
test('direct sends require a verified native connection for either backend',async()=>{
  for(const backend of ['codex','antigravity']){
    await assert.rejects(sharedSend({...input,backend}),{code:'SESSION_MISMATCH'});
  }
});
test('Codex treats leading slash as literal task text on every permission route, including near the prompt limit',async()=>{
  for(const permissions of ['deny-all','approve-reads','approve-writes','approve-all']){
    for(const prompt of ['/help','  \n/mention','/'+ 'x'.repeat(1024*1024-1),'normal /path']){
      const f=fixture();
      await sharedSend({...input,prompt,permissions},f.dependencies);
      const {text}=f.calls.find(c=>c[0]==='start')[1];
      assert.equal(text,prompt.trimStart().startsWith('/')?'Delegated task (literal text):\n'+prompt:prompt);
    }
  }
  const f=fixture();
  await sharedSend({...input,backend:'antigravity',prompt:'/path'},f.dependencies);
  assert.equal(f.calls.find(c=>c[0]==='start')[1].text,'/path');
});
function fixture(options = {}) {
  const calls = [];
  const handle = { backend: 'acpx-shared', acpxRecordId: 'record-1', backendSessionId: 'native-1', agentSessionId: 'agent-1', cwd };
  const status = { ...handle, models: { currentModelId: 'chosen-model' }, details: {
    cwd, closed: false, configOptions: structuredClone(record.acpx.config_options),
  } };
  const stopped = deferred();
  let statusCount = 0, requestId;
  const runtime = {
    async getStatus() {
      calls.push('status');
      if (options.statusWait) await options.statusWait;
      if (options.missing) return;
      const snapshot = { ...status, lastRequestId: requestId };
      return options.status?.(++statusCount, snapshot) ?? snapshot;
    },
    startTurn(value) {
      calls.push(['start', value]);
      if (options.startError) throw Error('start failed');
      requestId = value.requestId;
      return {
        promptStarted: options.promptStarted ?? (options.promptFailure ? Promise.reject(Error('not started')) : Promise.resolve()),
        result: options.hang ? stopped.promise.then(() => ({ status: 'cancelled', stopReason: 'cancelled' })) : Promise.resolve(options.terminal ?? { status: 'completed', stopReason: 'end_turn' }),
        events: (async function* () {
          if (options.hang) await stopped.promise;
          if (options.streamError) throw Error('stream failed');
          if (options.events) { yield* options.events; return; }
          yield { type: 'text_delta', stream: 'thought', tag: 'agent_thought_chunk', text: 'SECRET' };
          yield { type: 'status', text: 'hidden status' };
          yield { type: 'text_delta', stream: 'output', tag: 'tool_call', text: 'hidden tool' };
          yield { type: 'text_delta', stream: 'output', text: 'unknown origin' };
          for (let i = 0; i < (options.extraEvents ?? 0); i++) yield { type: 'status', text: `status-${i}` };
          yield { type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: 'Hello' };
          yield { type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: ' world' };
        })(),
        async cancel() { calls.push('cancel'); stopped.resolve(); if (options.cancelError) throw Error('cancel failed'); },
      };
    },
    async shutdown() { calls.push('shutdown'); stopped.resolve(); if (options.shutdownError) throw Error('shutdown failed'); },
    ensureSession() { assert.fail('must not ensure or create'); },
    cancel() { assert.fail('must not cancel an entire session'); },
  };
  const dependencies = {
    runtime,
    ...(options.fastTimeout ? { setTimeout: cb => setTimeout(cb, 5) } : {}),
  };
  return { calls, dependencies };
}
test('live selection comes from the verified connection and is published only for a written prompt',async()=>{
  for (const promptFailure of [true,false]){
    const observed=[], f=fixture({promptFailure});
    const result=await sharedSend({...input,requestId:'current',onSelection:s=>observed.push(s)},f.dependencies);
    assert.deepEqual(result.reportedSelection,{model:'chosen-model',reasoningEffort:'low'});
    assert.deepEqual(observed,promptFailure?[]:[result.reportedSelection]);
    assert.equal(f.calls.filter(c=>c==='status').length,2);
  }
});
test('disconnect preserves an in-flight verified checkpoint without swallowing the original failure', async () => {
  const observed = [];
  const error = Object.assign(Error('disconnected'), {code:'AGENT_DISCONNECTED'});
  const f = fixture({terminal:Promise.reject(error)});
  await assert.rejects(sharedSend({...input, onSelection:s=>observed.push(s)}, f.dependencies), e => e === error);
  assert.deepEqual(observed, [{model:'chosen-model', reasoningEffort:'low'}]);
  assert.deepEqual(f.calls.slice(-2), ['cancel','shutdown']);
});
test('selection cleanup never waits for prompt admission or publishes a late observation', async () => {
  const gate = deferred(), observed = [];
  const f = fixture({promptStarted:gate.promise,terminal:{status:'failed', error:{code:'AGENT_DISCONNECTED'}}});
  await assert.rejects(sharedSend({...input,onSelection:s=>observed.push(s)},f.dependencies), {code:'AGENT_DISCONNECTED'});
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(observed, []);
  assert.equal(f.calls.filter(c=>c==='status').length, 1);
});
function configFixture(options={}) {
  let stored=structuredClone({...record,messages:[{Agent:{}}],lastRequestId:'previous',lastSeq:8}), state=null;
  const calls=[];
  const api={
    acquire:async()=>{calls.push('lock');return async()=>calls.push('release');},
    guardAbsentOwner:async()=>async()=>{},
    readRecord:async()=>structuredClone(stored),writeRecord:async r=>{stored=structuredClone(r);calls.push('save');},
    readTail:async()=>options.tail??{requestId:null,activePartial:false,activeAnchored:true,sequence:10,messageSequence:8},
    verifyRetiredTurn:async()=>true,
    readConfigState:async()=>state,
    writeConfigState:async(r,s)=>{state={recordId:r.acpxRecordId,nativeSessionId:r.acpSessionId,...s};},
    advertisedModelState:s=>s,
    resolveRequestedModelId:({requestedModel})=>requestedModel,
    resolveRequestedConfigOption:({value})=>({modelConfigId:'model',resolvedValue:value}),
    applyModelSelection:(s,m)=>({...s,current_model_id:m,session_options:{model:m}}),
    applyConfigOptionSelection:(s,_k,v)=>({...s,config_options:[{id:'effort',category:'thought_level',currentValue:v}]}),
    async connectAndLoadSession(o) {
      calls.push('connect');assert.equal(o.strictResume,true);assert.equal(o.resumePolicy,'same-session-only');
      await o.beforeSession();
      if(options.resumeFailure)throw Object.assign(Error('cannot resume'),{code:'SESSION_RESUME_REQUIRED'});
      if(options.identityChange)o.record.acpSessionId='new-native';
      return {sessionId:o.record.acpSessionId,agentSessionId:o.record.agentSessionId};
    },
    applyLifecycleSnapshot:r=>{delete r.pid;},
    createClient() {
      let stop;
      return {
        close:async()=>stop?.(),getAgentLifecycleSnapshot:()=>({running:false}),
        hasActivePrompt:()=>false,hasUnresolvedPrompt:()=>false,
        setSessionModel:async(_id,value)=>{calls.push('model');if(options.modelError)throw options.modelError;return options.modelAck??{configOptions:[{id:'model',currentValue:value}]};},
        setSessionConfigOption:async(_id,key,value)=>{calls.push('effort');if(options.effortFailure)throw Object.assign(Error('bad effort'),{code:-32602});if(options.hang)return new Promise(resolve=>{stop=resolve;});return {configOptions:[{id:'model',currentValue:stored.acpx.current_model_id},{id:key,currentValue:value}]};},
      };
    },
  };
  const args={...input,record:structuredClone(stored),model:'new-model',reasoning_effort:'high',checkIdle:async()=>{calls.push('idle');return 'idle';}};
  return {api,args,calls,get state(){return state;},get stored(){return stored;},deps:{api,controlTimeoutMs:10}};
}
function agyState(model='chosen-model',effort='low') {
  return {current_model_id:model,session_options:{model},desired_config_options:{thought_level:effort},config_options:[
    {id:'model',category:'model',type:'select',currentValue:model,options:[{value:'chosen-model'},{value:'new-model'}]},
    {id:'thought_level',type:'select',currentValue:effort,options:[{group:'levels',options:[{value:'low'},{value:'high'}]}]},
  ]};
}
function agyFixture(options={}) {
  const f=configFixture(options);
  f.stored.acpx=agyState();f.args.backend='antigravity';f.args.record=structuredClone(f.stored);
  f.args.checkIdle=async()=>{f.calls.push('idle');return 'idle';};
  f.api.guardAbsentOwner=async()=>{f.calls.push('lease');return async()=>f.calls.push('unlease');};
  f.api.advertisedModelState=s=>({configId:'model',currentModelId:s.current_model_id});
  f.api.applyModelSelection=(_,m)=>agyState(m);
  f.api.applyConfigOptionSelection=(s,k,v)=>{assert.equal(k,'thought_level');return agyState(s.current_model_id,v);};
  return f;
}
test('Antigravity effort-only controls use thought_level, preserve the model and honor queue exclusion',async()=>{
  const f=agyFixture();delete f.args.model;
  const connect=f.api.connectAndLoadSession;
  f.api.connectAndLoadSession=o=>{assert.equal(o.replacingConfigOption.key,'thought_level');return connect(o);};
  const confirmed=await strictConfigure(f.args,f.deps);
  assert.deepEqual(confirmed.acpx,agyState('chosen-model','high'));
  assert.deepEqual(f.calls,['lock','lease','idle','connect','effort','save','save','unlease','release']);
  const busy=agyFixture();busy.api.guardAbsentOwner=async()=>{throw Object.assign(Error('busy'),{code:'SESSION_LOCKED'});};
  await assert.rejects(strictConfigure(busy.args,busy.deps),{code:'SESSION_LOCKED'});
  assert.deepEqual(busy.calls,['lock','release']);
});
test('Antigravity reconnect never accepts cached fallback, ambiguous ACKs or unsupported controls',async()=>{
  for(const modelAck of [{},{configOptions:[]},{configOptions:[{id:'model',currentValue:'other'}]},
    {configOptions:[{id:'model',category:'other',currentValue:'new-model'}]},
    {configOptions:[{id:'model',currentValue:'new-model'},{id:'model',currentValue:'new-model'}]},
    {configOptions:[{id:'model',currentValue:'new-model'},{id:'alias',category:'model',currentValue:'new-model'}]}]){
    const f=agyFixture({modelAck});
    await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
    assert.equal(f.state.causeCode,'CONFIGURATION_MISMATCH');assert.equal(f.state.phase,'verify');
    assert.ok(!f.calls.includes('effort'));assert.equal(f.calls.at(-2),'unlease');
    await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
    assert.equal(f.calls.filter(c=>c==='connect').length,1);
  }
  const unsupported=agyFixture();unsupported.args.model='alias';
  await assert.rejects(strictConfigure(unsupported.args,unsupported.deps),{code:'CONFIGURATION_FAILED'});
  assert.ok(!unsupported.calls.includes('model'));
});
test('Antigravity validates persisted state and native option identity before and after sending',async()=>{
  const expectedSelection={model:'chosen-model',reasoningEffort:'low',nativeSessionId:record.acpSessionId};
  const a={...input,backend:'antigravity',record:{...record,acpx:agyState(),messages:[{Agent:{}}]}};
  const configOptions=a.record.acpx.config_options;
  const status=(_,s)=>({...s,details:{...s.details,configOptions}});
  const good=fixture({status});
  const reported = await sharedSend(a,{...good.dependencies,expectedSelection});
  assert.equal(reported.model,'chosen-model');
  assert.deepEqual(reported.reportedSelection, { model:'chosen-model', reasoningEffort:'low' });
  for(const patch of [{desired_config_options:{reasoning_effort:'low'}},{desired_config_options:{thought_level:'high'}},
      {session_options:{model:'other'}},{config_options:[...configOptions,configOptions[1]]},
      {config_options:[configOptions[0],{id:'reasoning_effort',category:'thought_level',currentValue:'low'}]}]){
    const f=fixture({status});
    await assert.rejects(sharedSend({...a,record:{...a.record,acpx:{...a.record.acpx,...patch}}},{...f.dependencies,expectedSelection}),{code:'CONFIGURATION_MISMATCH'});
    assert.equal(f.calls.length,0);
  }
  for(const driftAt of [1,2]){
    const f=fixture({status:(n,s)=>n!==driftAt?status(n,s):{...s,details:{...s.details,configOptions:[...configOptions,{...configOptions[1],currentValue:'high'}]}}});
    await assert.rejects(sharedSend(a,{...f.dependencies,expectedSelection}),{code:'CONFIGURATION_MISMATCH'});
    assert.equal(f.calls.filter(c=>c[0]==='start').length,driftAt-1);
  }
});
test('retired SIGTERM owner requires a matching final journal event under both locks',async()=>{
  for(const backend of ['codex','antigravity'])for(const scenario of ['ok','live-pid','changed-request','changed-exit','missing-tail','in-flight','wrong-final','busy-lease','broken-journal']){
    const f=backend==='codex'?configFixture():agyFixture({modelAck:{configOptions:agyState('new-model').config_options}});
    Object.assign(f.stored,{lastAgentExitSignal:'SIGTERM',lastAgentDisconnectReason:'process_exit',lastSeq:8,lastPromptAt:'2026-01-01T00:00:01Z',lastAgentExitAt:'2026-01-01T00:00:10Z'});
    f.args.record=structuredClone(f.stored);f.args.checkIdle=async()=> 'retired';
    if(scenario==='live-pid')f.stored.pid=555;
    if(scenario==='changed-request')f.stored.lastRequestId='another';
    if(scenario==='changed-exit')f.stored.lastAgentExitSignal='SIGKILL';
    f.api.guardAbsentOwner=async()=>{if(scenario==='busy-lease')throw Error('busy');f.calls.push('lease');return async()=>f.calls.push('unlock-lease');};
    f.api.readTail=async()=>({requestId:scenario==='in-flight'?'busy':null,activeAnchored:scenario!=='missing-tail',activePartial:false,sequence:10,messageSequence:8});
    f.api.verifyRetiredTurn=async()=>{f.calls.push('proof');if(scenario==='broken-journal')throw Error('unreadable');return scenario!=='wrong-final';};
    if(scenario==='ok'){
      await strictConfigure(f.args,f.deps);
      assert.deepEqual(f.calls.slice(0,4),['lock','lease','proof','connect']);assert.equal(f.state.state,'confirmed');
    }else{
      await assert.rejects(strictConfigure(f.args,f.deps));assert.equal(f.state,null);assert.ok(!f.calls.includes('connect'));
    }
    assert.equal(f.calls.at(-1),'release');if(f.calls.includes('lease'))assert.equal(f.calls.at(-2),'unlock-lease');
  }
});
test('strict configure preserves history/native IDs and confirms model before effort',async()=>{
  const f=configFixture();const r=await strictConfigure(f.args,f.deps);
  assert.equal(r.acpSessionId,record.acpSessionId);assert.equal(r.agentSessionId,record.agentSessionId);assert.deepEqual(r.messages,[{Agent:{}}]);
  assert.equal(r.acpx.current_model_id,'new-model');assert.equal(r.acpx.config_options[0].currentValue,'high');
  assert.ok(f.calls.indexOf('model')<f.calls.indexOf('effort'));assert.equal(f.calls.at(-1),'release');assert.equal(f.state.state,'confirmed');
});
test('configure diagnostics retain safe phase and native category without backend text',async()=>{
  const f=configFixture({resumeFailure:true});
  await assert.rejects(strictConfigure(f.args,f.deps),e=>{assert.deepEqual(e.details,{causeCode:'SESSION_RESUME_REQUIRED',phase:'resume',acknowledged:[]});return true;});
  assert.equal(f.state.phase,'resume');
  const g=configFixture({effortFailure:true});
  await assert.rejects(strictConfigure(g.args,g.deps),e=>{assert.deepEqual(e.details,{causeCode:-32602,phase:'configure_effort',acknowledged:['model']});return true;});
});
test('Codex never treats a missing or contradictory native model acknowledgement as a selection',async()=>{
  for(const modelAck of [{},{configOptions:[{id:'model',currentValue:'desktop-default'}]}]){
    const f=configFixture({modelAck});
    await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
    assert.equal(f.state.causeCode,'CONFIGURATION_MISMATCH');assert.ok(!f.calls.includes('effort'));
  }
});
test('definite Codex option refusals allow only explicit correction, not implicit send',async()=>{
  for(const modelError of [{code:'ACP_MODEL_UNSUPPORTED'},{acp:{code:-32602,message:'PRIVATE'}}]){
    const options={modelError},f=configFixture(options);
    await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_FAILED'});
    assert.equal(f.state.state,'failed');assert.ok(!JSON.stringify(f.state).includes('PRIVATE'));
    await assert.rejects(assertConfigurationReady(record,f.api),{code:'CONFIGURATION_FAILED'});
    delete options.modelError;await strictConfigure(f.args,f.deps);assert.equal(f.state.state,'confirmed');
  }
});
test('strict configure refuses unsettled/partial/missing history journal',async()=>{
  for(const tail of [{requestId:'active',activeAnchored:true},{requestId:null,activePartial:true,activeAnchored:true},{requestId:null,activeAnchored:false}]) {
    const f=configFixture({tail});await assert.rejects(strictConfigure(f.args,f.deps),{code:'SESSION_OUTCOME_UNKNOWN'});
    assert.ok(!f.calls.includes('connect'));assert.equal(f.calls.at(-1),'release');
  }
});
test('strict resume failure and changed identity cannot generate/new or retry',async()=>{
  for(const options of [{resumeFailure:true},{identityChange:true}]) {
    const f=configFixture(options);await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
    assert.ok(!f.calls.includes('model'));assert.equal(f.state.state,'unknown');
    await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
    assert.equal(f.calls.filter(c=>c==='connect').length,1);
  }
});
test('partial config is durable, blocks later send, and timeout stays unknown',async()=>{
  for(const options of [{effortFailure:true},{hang:true}]) {
    const f=configFixture(options);await assert.rejects(strictConfigure(f.args,f.deps),{code:options.hang?'CONFIGURATION_OUTCOME_UNKNOWN':'CONFIGURATION_FAILED'});
    assert.equal(f.stored.acpx.current_model_id,'new-model');assert.deepEqual(f.state.acknowledged,['model']);
    const code=options.hang?'CONFIGURATION_OUTCOME_UNKNOWN':'CONFIGURATION_FAILED';
    await assert.rejects(assertConfigurationReady(record,f.api),{code});
  }
});
test('configuration abort between model and effort stops subsequent mutation',async()=>{
  const f=configFixture(),c=new AbortController();
  f.api.applyModelSelection=(s,m)=>{c.abort();return {...s,current_model_id:m};};
  await assert.rejects(strictConfigure({...f.args,signal:c.signal},f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
  assert.ok(f.calls.includes('model'));assert.ok(!f.calls.includes('effort'));assert.equal(f.state.state,'unknown');
});
test('unconfirmed model blocks effort and sending',async()=>{
  const f=configFixture();f.api.applyModelSelection=s=>s;
  await assert.rejects(strictConfigure(f.args,f.deps),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
  assert.ok(!f.calls.includes('effort'));assert.equal(f.state.state,'unknown');
});
test('native lock denial starts no connection and never falls back',async()=>{
  const f=configFixture();f.api.acquire=async()=>{throw Object.assign(Error('busy native lock'),{code:'SESSION_LOCKED'});};
  await assert.rejects(strictConfigure(f.args,f.deps),{code:'SESSION_LOCKED'});assert.equal(f.calls.length,0);
});
test('observation timeout never starts execution deadline or reaches ACP timeout',async()=>{
  const f=fixture();await sharedSend({...input,timeout:10},{...f.dependencies,setTimeout:()=>assert.fail('observation must not create execution timer')});
  assert.equal(f.calls.find(c=>Array.isArray(c)&&c[0]==='start')[1].timeoutMs,undefined);
  assert.ok(!f.calls.includes('cancel'));
});
test('classifies actionable ACP errors', () => {
  assert.equal(classifyExternalError('Selected model is at capacity. Please try a different model.').code, 'MODEL_AT_CAPACITY');
  assert.equal(classifyExternalError('401 Unauthorized').code, 'AUTHENTICATION_FAILED');
  assert.equal(classifyExternalError('ordinary failure'), null);
});
test('captures bounded sanitized ACP trace while preserving assistant-only text', async () => {
  const f = fixture({ extraEvents: 300 });
  const result = await sharedSend(input, f.dependencies);
  assert.equal(result.traceAvailable, true);
  assert.equal(result.summary.eventCount, result.trace.length);
  assert.equal(result.summary.counts.text_delta >= 2, true);
  assert.equal(result.summary.counts.status >= 1, true);
  assert.equal(result.summary.counts.turn_result, 1);
  assert.equal(result.summary.truncated, true);
  assert.ok(result.trace.every(event => !('rawInput' in event) && !('rawOutput' in event)));
  assert.ok(result.trace.every(event => event.text !== 'SECRET'));
  assert.equal(result.text, 'Hello world');
});
test('injected connection returns assistant-only output and shuts down', async () => {
  const f = fixture();
  const result = await sharedSend(input, f.dependencies);
  assert.equal(result.text, 'Hello world');
  assert.equal(result.nativeSessionId, 'native-1');
  assert.equal(result.recordId, 'record-1');
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(f.calls.filter(x => Array.isArray(x) && x[0] === 'start').length, 1);
  assert.equal(f.calls.at(-1), 'shutdown');
  assert.ok(!f.calls.includes('cancel'));
});
test('empty answers use only public tool failures before trace/sink limits, never policy, private activity or backend metadata', async () => {
  const failed = {type:'tool_call',tag:'tool_call_update',toolCallId:'tool-1',status:'failed',rawOutput:'PRIVATE'};
  const terminal = {status:'completed',stopReason:'end_turn',_meta:{permissionStats:{denied:3},taskFailure:'PERMISSION_DENIED'}};
  const pause = {type:'text_delta',stream:'output',tag:'agent_message_chunk',text:' \t\r\n'};
  for (const events of [[], [{...failed,status:'cancelled'}], [{...failed,kind:'think'}], [{...failed,meta:{origin:'analysis'}}],
    [{...failed,visibility:'private'}], [{...failed,toolCallId:'invalid id'}],
    [{...failed,tag:'tool_call',status:'pending',kind:'think'},failed],
    [{...pause,stream:'thought',tag:'agent_thought_chunk',text:'PRIVATE permission denied'}]]) {
    const f = fixture({events:[...events,pause],terminal});
    const result = await sharedSend(input,f.dependencies);
    assert.equal(result.taskFailure,'EMPTY_RESPONSE');
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|permissionStats/);
    assert.equal(result.ok,true);assert.equal(result.stopReason,'end_turn');
    assert.equal(result.recordId,record.acpxRecordId);assert.equal(result.nativeSessionId,record.acpSessionId);
    assert.ok(!f.calls.includes('cancel'));
  }
  const f = fixture({events:[...Array.from({length:320},()=>({type:'status'})),failed,pause],terminal});
  const result = await sharedSend({...input,onEvents:async()=>{throw Error('PRIVATE');}},f.dependencies);
  assert.equal(result.taskFailure,'TOOL_FAILED_NO_ANSWER');
  assert.equal(result.eventGap.code,'EVENT_SINK_FAILED');assert.equal(result.summary.truncated,true);
  assert.ok(!result.trace.some(e=>e.status==='failed'));
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|permissionStats/);
});
test('empty classification precedes the 64k tail cut; nonempty output wins over any failure evidence',async()=>{
  for(const answer of ['ok'+' '.repeat(65000),' '.repeat(65000)]) {
    const terminal={status:'completed',stopReason:'end_turn',permissionStats:{requested:2,denied:1,cancelled:1,approved:0}};
    const f=fixture({terminal,events:[{type:'tool_call',toolCallId:'t',status:'failed'},
      {type:'text_delta',stream:'output',tag:'agent_message_chunk',text:answer}]});
    const output=await sharedSend(input,f.dependencies);
    assert.equal(output.text.trim(),'');assert.equal(output.truncated,true);
    assert.equal('taskFailure' in output,!answer.trim());
    if(!answer.trim())assert.equal(output.taskFailure,'PERMISSION_DENIED');
  }
});
test('only confirmed cancellations with a scoped denial include a Windows diagnosis',async()=>{
  for(const [denied,windowsCause,expected] of [[true,'WINDOWS_TEMP_DENIED','WINDOWS_TEMP_DENIED'],[false,'WINDOWS_TEMP_DENIED'],[true,'PRIVATE']]){
    const permissionStats={requested:1,denied:Number(denied),approved:Number(!denied),cancelled:0};
    const f=fixture({terminal:{status:'cancelled',stopReason:'cancelled',confirmedCancellation:true,permissionStats,windowsCause}});
    const result=await sharedSend(input,f.dependencies);
    assert.equal(result.error.code,denied?'TURN_CANCELLED_AFTER_DENIAL':'TURN_CANCELLED');
    assert.deepEqual(result.error.details,expected?{causeCode:expected}:undefined);
    assert.equal(result.text,'');
  }
});
test('selection is bound to the configured IDs, model and effort even if a replacement is internally consistent',async()=>{
  const expected={recordId:'record-1',nativeSessionId:'native-1',agentSessionId:'agent-1',model:'chosen-model',reasoningEffort:'low'};
  for(const change of [{recordId:'other'},{nativeSessionId:'other'},{agentSessionId:'other'},{model:'other'},{reasoningEffort:'high'}]){
    const f=fixture();
    await assert.rejects(sharedSend(input,{...f.dependencies,expectedSelection:{...expected,...change}}),e=>['SESSION_MISMATCH','CONFIGURATION_MISMATCH'].includes(e.code));
    assert.equal(f.calls.length,0);
  }
  const f=fixture(), reported=await sharedSend(input,{...f.dependencies,expectedSelection:expected});
  assert.equal(reported.model,expected.model);
  assert.deepEqual(reported.reportedSelection, { model:'chosen-model', reasoningEffort:'low' });
});
test('only standalone Codex rejection envelopes override end_turn; quotations remain ordinary output',async()=>{
  const rejection="The 'chosen-model' model is not supported when using Codex with a ChatGPT account.";
  const warning='Warning: Model metadata for `chosen-model` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.';
  const capacity='Selected model is at capacity. Please try a different model.';
  const part=text=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text});
  for(const body of [rejection,warning+'\r\n\r\n'+rejection+'\n',capacity]){
    const f=fixture({events:[part(body.slice(0,8)),part(body.slice(8))]});
    await assert.rejects(sharedSend(input,f.dependencies),e=>{
      assert.deepEqual(e.reportedSelection, { model:'chosen-model', reasoningEffort:'low' });
      return e.code===(body===capacity?'MODEL_AT_CAPACITY':'MODEL_UNSUPPORTED') && e.details.confirmedBackendRejection===true && e.details.trace.at(-1).status==='failed';
    });
    assert.ok(!f.calls.includes('cancel'));
  }
  const drift=fixture({events:[part(capacity)],status:(n,s)=>n===2?{...s,models:{currentModelId:'other'}}:s});
  await assert.rejects(sharedSend(input,drift.dependencies),e=>e.code==='CONFIGURATION_MISMATCH' && e.reportedSelection===undefined);
  for(const body of ['Example: '+rejection,rejection+'\nHere is why.',rejection.replace('chosen-model','other'),warning]){
    const f=fixture({events:[part(body)]});assert.equal((await sharedSend(input,f.dependencies)).text,body);
  }
});
test('stream filtering precedes trace, callbacks, partial error text and final output across tools',async()=>{
  const part=text=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text});
  const events=[part('pass'),part('word='),{type:'tool_call',toolCallId:'t',status:'completed'},part('SYNTHETIC_SENTINEL'),part(' safe')];
  for(const terminal of [undefined,{status:'failed',error:{code:'TURN_FAILED'}}]){
    const f=fixture({events,terminal}),seen=[];
    const result=await sharedSend({...input,onEvents:batch=>seen.push(...batch)},f.dependencies).catch(e=>e.details);
    assert.ok(!JSON.stringify([result,seen]).includes('SYNTHETIC_SENTINEL'));
    assert.equal(result.text??result.partialText,'password=[REDACTED] safe');
    assert.ok(seen.some(e=>e.type==='tool_call'));
  }
});
test('missing existing session never ensures, prompts or retries', async () => {
  const f = fixture({ missing: true });
  await assert.rejects(sharedSend(input, f.dependencies), { code: 'SESSION_MISMATCH' });
  assert.deepEqual(f.calls, ['status', 'shutdown']);
});
test('preflight rejects changed native identity and model/effort', async () => {
  for (const change of [
    s => ({ ...s, backendSessionId: 'new-native' }),
    s => ({ ...s, models: { currentModelId: 'wrong' } }),
    s => ({ ...s, details: { ...s.details, configOptions: [] } }),
    s => ({ ...s, details: { ...s.details, closed: true } }),
  ]) {
    const f = fixture({ status: (_, s) => change(s) });
    await assert.rejects(sharedSend(input, f.dependencies));
    assert.ok(!f.calls.some(x => Array.isArray(x) && x[0] === 'start'));
    assert.equal(f.calls.at(-1), 'shutdown');
  }
});
test('postflight identity/config changes reject success even after the record advances', async () => {
  for (const lastRequestId of ['current', 'other']) for (const [code, change] of [
    ['SESSION_MISMATCH', {backendSessionId:'replacement'}],
    ['CONFIGURATION_MISMATCH', {models:{currentModelId:'other'}}],
  ]) {
    const f = fixture({status:(n,s)=>n === 2 ? {...s, lastRequestId, ...change} : s});
    await assert.rejects(sharedSend({...input,requestId:'current'},f.dependencies), {code});
    assert.deepEqual(f.calls.slice(-2), ['cancel', 'shutdown']);
  }
});
test('native replacement during an empty first turn fails without retry', async () => {
  const r = { ...record, messages: [], acpx: { ...record.acpx, session_origin: 'new' } };
  const f = fixture({ status: (n, s) => n === 2 ? { ...s, backendSessionId: 'initialized-native', agentSessionId: 'initialized-agent' } : s });
  await assert.rejects(sharedSend({ ...input, record: r }, f.dependencies), {code:'SESSION_MISMATCH'});
  assert.equal(f.calls.filter(x => Array.isArray(x) && x[0] === 'start').length, 1);
  const agy=fixture({status:(n,s)=>n===2?{...s,agentSessionId:'replacement'}:s});
  await assert.rejects(sharedSend({...input,backend:'antigravity',record:r},agy.dependencies),{code:'SESSION_MISMATCH'});
});
test('history, import marker, unknown messages and non-new origin forbid native change', async () => {
  for (const patch of [
    { messages: [{ User: {} }] }, { messages: [{ Agent: {} }] }, { messages: ['Resume'] },
    { messages: [], importedFrom: { source: 'import' } }, { messages: undefined },
    { messages: [], acpx: { ...record.acpx, session_origin: 'resume' } },
  ]) {
    const r = { ...record, messages: [], acpx: { ...record.acpx, session_origin: 'new' }, ...patch };
    const f = fixture({ status: (n, s) => n === 2 ? { ...s, backendSessionId: 'replacement' } : s });
    await assert.rejects(sharedSend({ ...input, record: r }, f.dependencies), { code: 'SESSION_MISMATCH' });
  }
});
test('first turn never permits record/cwd/config changes or preflight drift', async () => {
  const r = { ...record, messages: [], acpx: { ...record.acpx, session_origin: 'new' } };
  for (const change of [
    s => ({ ...s, acpxRecordId: 'other-record' }),
    s => ({ ...s, details: { ...s.details, cwd: path.resolve('other') } }),
    s => ({ ...s, models: { currentModelId: 'other-model' } }),
    s => ({ ...s, backendSessionId: '' }),
  ]) {
    const f = fixture({ status: (n, s) => n === 2 ? change(s) : s });
    await assert.rejects(sharedSend({ ...input, record: r }, f.dependencies));
  }
  const f = fixture({ status: (_, s) => ({ ...s, backendSessionId: 'already-changed' }) });
  await assert.rejects(sharedSend({ ...input, record: r }, f.dependencies), { code: 'SESSION_MISMATCH' });
  assert.ok(!f.calls.some(x => Array.isArray(x) && x[0] === 'start'));
});
test('failed/cancelled/non-end-turn outcomes throw with cleanup, never retry', async () => {
  for (const terminal of [
    { status: 'failed', error: { code: 'RESUME_REQUIRED', message: 'cannot load' } },
    { status: 'cancelled', stopReason: 'cancelled' },
    { status: 'completed', stopReason: 'max_tokens' },
  ]) {
    const f = fixture({ terminal, promptFailure: true });
    await assert.rejects(sharedSend(input, f.dependencies));
    assert.deepEqual(f.calls.slice(-2), ['cancel', 'shutdown']);
    assert.equal(f.calls.filter(x => Array.isArray(x) && x[0] === 'start').length, 1);
  }
});
test('explicit execution timeout cancels request before shutdown', async () => {
  const f = fixture({ hang: true, fastTimeout: true });
  await assert.rejects(sharedSend({...input,executionTimeout:10}, f.dependencies), { code: 'EXECUTION_TIMEOUT' });
  assert.deepEqual(f.calls.slice(-2), ['cancel', 'shutdown']);
});
test('timeout during the identity check cannot dispatch a prompt after shutdown', async () => {
  const gate = deferred();
  const f = fixture({ statusWait: gate.promise, fastTimeout: true });
  await assert.rejects(sharedSend({...input,executionTimeout:10}, f.dependencies), { code: 'EXECUTION_TIMEOUT' });
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['status', 'shutdown']);
});
test('abort targets this turn; pre-aborted signal starts no runtime', async () => {
  const controller = new AbortController();
  controller.abort();
  const f = fixture();
  await assert.rejects(sharedSend({ ...input, signal: controller.signal }, f.dependencies), { code: 'ABORTED' });
  assert.equal(f.calls.length, 0);
  const c = new AbortController();
  const g = fixture({ hang: true });
  const task = sharedSend({ ...input, signal: c.signal }, g.dependencies);
  setImmediate(() => c.abort());
  await assert.rejects(task, { code: 'ABORTED' });
  assert.deepEqual(g.calls.slice(-2), ['cancel', 'shutdown']);
});
test('cleanup failure does not overwrite original error or skip shutdown', async () => {
  const f = fixture({ streamError: true, cancelError: true, shutdownError: true });
  await assert.rejects(sharedSend(input, f.dependencies), e => {
    assert.equal(e.message, 'stream failed');
    assert.equal(e.details.cleanupErrors.length, 2);
    return true;
  });
  assert.deepEqual(f.calls.slice(-2), ['cancel', 'shutdown']);
});
test('synchronous start failure still shuts down and never retries', async () => {
  const f = fixture({ startError: true });
  await assert.rejects(sharedSend(input, f.dependencies), /start failed/);
  assert.equal(f.calls.at(-1), 'shutdown');
  assert.ok(!f.calls.includes('cancel'));
});
test('shutdown error fails an otherwise completed turn', async () => {
  const f = fixture({ shutdownError: true });
  await assert.rejects(sharedSend(input, f.dependencies), { code: 'CLEANUP_FAILED' });
});
test('validation refuses closed/foreign records and missing launch config', async () => {
  for (const patch of [{ argv: undefined }, { record: { ...record, closed: true } },
    { record: { ...record, cwd: path.resolve('another') } }, { argv: ['other'] }, { timeout: 0 }]) {
    const f = fixture();
    await assert.rejects(sharedSend({ ...input, ...patch }, f.dependencies));
    assert.equal(f.calls.length, 0);
  }
});

test('onEvent receives complete public deltas before completion, never reasoning/raw payloads', async () => {
  const long='Public text '.repeat(600), seen=[];
  const events=[
    {type:'text_delta',stream:'output',tag:'agent_message_chunk',text:long,raw:{secret:'raw'}},
    {type:'text_delta',stream:'reasoning',tag:'agent_message_chunk',text:'PRIVATE'},
    {type:'text_delta',stream:'output',tag:'agent_message_chunk',meta:{kind:'reasoning'},text:'PRIVATE'},
    {type:'reasoning',text:'PRIVATE'}, {type:'unknown',text:'PRIVATE'},
    {type:'tool_call',kind:'think',title:'PRIVATE'},
    {type:'tool_call',kind:'execute',toolCallId:'t1',status:'completed',title:'Run tests',text:'raw secret',rawInput:{secret:'raw'}},
  ];
  const f=fixture({events});
  const result=await sharedSend({...input,onEvent:async e=>{seen.push(e);assert.ok(!f.calls.includes('shutdown'));}},f.dependencies);
  assert.equal(seen[0].text,long);
  assert.equal(result.trace[0].text.length,1024);
  assert.equal(result.trace[0].truncated,true);
  assert.equal(JSON.stringify(seen).includes('PRIVATE'),false);
  assert.equal(result.text,long);
  assert.equal(JSON.stringify(seen).includes('raw'),false);
  assert.equal(seen.at(-1).backendReported,true);
  assert.equal(seen.at(-1).type,'turn_result');
});
test('sanitizer fails closed for every private marker and redacts common credentials',()=>{
  for(const type of ['__proto__','constructor','toString'])assert.equal(sanitizeEvent({type,text:'private'}),null);
  for(const field of ['type','stream','tag','kind','role','channel'])assert.equal(sanitizeEvent({type:'status',[field]:'reasoning'}),null);
  const event=sanitizeEvent({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'Bearer abcdef api_key=secret-value',rawInput:'private'});
  assert.equal(event.text,'Bearer [REDACTED] api_key=[REDACTED]');
  assert.equal(event.rawInput,undefined);
});
test('serialized trace hard limit includes Unicode, JSON escapes, commas and repeated evictions', async()=>{
  const events=[];
  for(let i=0;i<250;i++)events.push({type:'tool_call',toolCallId:String(i),title:'x'.repeat(160),status:'completed',kind:'execute'});
  for(let i=0;i<160;i++)events.push({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'\u0000漢😀'.repeat(600)});
  const f=fixture({events});const result=await sharedSend(input,f.dependencies);
  assert.ok(Buffer.byteLength(JSON.stringify(result.trace))<=64*1024);
  assert.ok(result.trace.length<=256);
  assert.equal(result.trace.at(-1).type,'turn_result');
  assert.equal(result.summary.truncated,true);
});
test('sync throw and async rejection sinks report gaps without failing generation or leaking rejection text',async()=>{
  for(const onEvent of [()=>{throw Error('PRIVATE sink failure');},async()=>{throw Error('PRIVATE sink failure');}]) {
    const f=fixture();const result=await sharedSend({...input,onEvent},f.dependencies);
    assert.equal(result.ok,true);assert.equal(result.eventGap.code,'EVENT_SINK_FAILED');
    assert.equal(result.eventGap.droppedEvents,null);assert.ok(result.eventWarning);
    assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
  }
});
test('never-settling and late-rejecting sinks have bounded drain and no unhandled promise',async()=>{
  let reject;const pending=new Promise((_resolve,r)=>{reject=r;});
  const f=fixture();const start=Date.now();
  const result=await sharedSend({...input,onEvent:()=>pending},{...f.dependencies,sinkTimeoutMs:10});
  assert.equal(result.eventGap.code,'EVENT_SINK_TIMEOUT');assert.ok(Date.now()-start<1000);
  reject(Error('late rejection'));
  await new Promise(resolve=>setImmediate(resolve));
});
test('bounded sink overflow is explicit and failure details preserve gaps',async()=>{
  const events=Array.from({length:10},()=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'x'.repeat(900000)}));
  const f=fixture({events});
  const result=await sharedSend({...input,onEvent:()=>new Promise(()=>{})},{...f.dependencies,sinkTimeoutMs:100});
  assert.equal(result.eventGap.code,'EVENT_SINK_OVERFLOW');assert.equal(result.eventGap.droppedEvents,null);
  const g=fixture({status:(n,s)=>n===2?{...s,backendSessionId:'changed'}:s});
  await assert.rejects(sharedSend({...input,onEvent:()=>Promise.reject(Error('sink'))},g.dependencies),e=>{
    assert.equal(e.code,'SESSION_MISMATCH');assert.equal(e.details.eventGap.code,'EVENT_SINK_FAILED');return true;
  });
});

test('event-count overflow counts known rejected events without inventing uncertain loss',async()=>{
  const gate=deferred(),seen=[];
  const events=Array.from({length:17000},(_,i)=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:`${i},`}));
  const f=fixture({events,status:(n,s)=>{if(n===2)gate.resolve();return s;}});
  const result=await sharedSend({...input,onEvents:async batch=>{await gate.promise;seen.push(...batch);} },f.dependencies);
  assert.equal(seen.length,16384);assert.equal(result.eventGap.code,'EVENT_SINK_OVERFLOW');
  assert.equal(result.eventGap.droppedEvents,617);assert.deepEqual(seen.map(e=>e.text),events.slice(0,16384).map(e=>e.text));
});
test('batch callback has priority, preserves order and excludes private fields',async()=>{
  const seen=[], batches=[];
  const events=Array.from({length:1000},(_,i)=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:`${i},`,rawInput:'PRIVATE'}));
  events.splice(100,0,{type:'text_delta',stream:'thought',tag:'agent_thought_chunk',text:'PRIVATE'});
  const f=fixture({events});
  const result=await sharedSend({...input,onEvent:()=>assert.fail('legacy must not run'),onEvents:async batch=>{batches.push(batch.length);await new Promise(resolve=>setImmediate(resolve));seen.push(...batch);} },f.dependencies);
  assert.equal(result.eventGap,undefined);assert.equal(seen.length,1001);
  assert.deepEqual(seen.slice(0,-1).map(e=>e.text),Array.from({length:1000},(_,i)=>`${i},`));
  assert.ok(batches.every(n=>n<=256));assert.ok(batches.length<40);
  assert.ok(!JSON.stringify(seen).includes('PRIVATE'));
});
test('sparse updates coalesce after immediate delivery and flush at EOF without changing order',async()=>{
  const first=deferred(),batches=[];
  const delta=text=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text});
  const events=(async function*(){
    yield delta('first');await first.promise;
    for(let i=0;i<12;i++){await new Promise(r=>setImmediate(r));yield delta(`${i},`);}
  })();
  const f=fixture({events});
  const result=await sharedSend({...input,onEvents:async batch=>{batches.push(batch);first.resolve();}},f.dependencies);
  assert.equal(result.eventGap,undefined);
  assert.deepEqual(batches[0].map(e=>e.text),['first']);
  assert.ok(batches.some(b=>b.length>1));
  assert.equal(batches.flat().map(e=>e.text).join(''),'first0,1,2,3,4,5,6,7,8,9,10,11,');
  assert.equal(batches.at(-1).at(-1).type,'turn_result');
});
test('progressing backlog exceeds callback deadline without being treated as stalled',async()=>{
  const seen=[];const events=Array.from({length:8},(_,i)=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:String(i)}));
  const f=fixture({events});
  const result=await sharedSend({...input,onEvent:async e=>{await new Promise(resolve=>setTimeout(resolve,20));seen.push(e);} },{...f.dependencies,sinkTimeoutMs:100,sinkFinishMs:2000});
  assert.equal(result.eventGap,undefined);assert.equal(seen.length,9);
});
test('absolute final drain budget is distinct from callback stall and absorbs late rejection',async()=>{
  let reject;const f=fixture();
  const result=await sharedSend({...input,onEvents:()=>new Promise((_,r)=>{reject=r;})},{...f.dependencies,sinkTimeoutMs:500,sinkFinishMs:10});
  assert.equal(result.eventGap.code,'EVENT_SINK_DRAIN_LIMIT');assert.equal(result.eventGap.droppedEvents,null);
  reject(Error('late private failure'));await new Promise(resolve=>setImmediate(resolve));
});
test('abort arriving during final drain applies the shorter cancellation grace',async()=>{
  const controller=new AbortController(),gate=deferred();let abort;
  const f=fixture();const started=Date.now();
  const result=await sharedSend({...input,signal:controller.signal,onEvents:()=>{abort??=setTimeout(()=>controller.abort(),20);return gate.promise;} },{...f.dependencies,sinkTimeoutMs:10000,sinkFinishMs:30000});
  assert.equal(result.eventGap.code,'EVENT_SINK_DRAIN_LIMIT');assert.equal(result.eventGap.droppedEvents,null);
  assert.ok(Date.now()-started<4000);gate.resolve();await new Promise(resolve=>setImmediate(resolve));
});
test('healthy async sink drains all queued public events in order before returning',async()=>{
  const seen=[];
  const events=Array.from({length:80},(_,i)=>({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:String(i)+','}));
  const f=fixture({events});
  const result=await sharedSend({...input,onEvent:async e=>{await new Promise(resolve=>setImmediate(resolve));seen.push(e);} },f.dependencies);
  assert.equal(result.eventWarning,undefined);
  assert.equal(seen.length,81);
  assert.equal(seen.slice(0,-1).map(e=>e.text).join(''),events.map(e=>e.text).join(''));
  assert.equal(seen.at(-1).backendReported,true);
});
