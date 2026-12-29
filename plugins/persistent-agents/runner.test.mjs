import {test} from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {run,validate,summarizeShow,classifyCliError,handleRequest,serializeError,withSessionLock} from './runner.mjs';
const base={backend:'codex',session:'t1',cwd:'C:\\work'};
test('configuration preflight preserves runtime failures without exposing CLI details',async()=>{
  for(const code of ['DEPENDENCY_MISSING','RUNTIME_VERSION_UNSUPPORTED','RUNTIME_MODULE_MISMATCH']){
    const probe=async()=>{throw Object.assign(Error('PRIVATE'),{code,details:{message:'PRIVATE'}});};
    await assert.rejects(run({...base,action:'configure',model:'m'},probe),error=>{
      assert.equal(error.code,code);
      assert.doesNotMatch(JSON.stringify(serializeError(error)),/PRIVATE/);
      return true;
    });
  }
});
test('unsupported approval has a public refusal code before any launch, with or without selection', async () => {
  for (const executionConfig of [undefined, {model:'m',reasoningEffort:'high'}]) {
    await assert.rejects(run({...base,action:'send',prompt:'test',permissions:'unsupported',executionConfig},
      () => assert.fail('unexpected launch')), {code:'PROJECT_ACCESS_UNSUPPORTED'});
  }
});
test('reject invalid backend and session',()=>{assert.throws(()=>validate({...base,action:'ensure',backend:'other'}));assert.throws(()=>validate({...base,action:'ensure',session:'../oops'}));});
test('configuration never combined with send',()=>assert.throws(()=>validate({...base,action:'send',prompt:'hi',model:'x'})));
test('configured send has a narrow data-only contract and never pre-ensures',async()=>{
  for(const executionConfig of [{},[],{model:1},{model:'x',callback:()=>{}},{reasoningEffort:'\u0000'}])assert.throws(()=>validate({...base,action:'send',prompt:'hi',executionConfig}));
  const calls=[];
  const result=await run({...base,action:'send',prompt:'hi',requestId:'durable-1',executionConfig:{model:'m',reasoningEffort:'high'}},async argv=>{calls.push(argv);return {rows:[{agents:{codex:{argv:['fake']}}}]};},{configuredFirstTurn:async a=>{assert.equal(a.requestId,'durable-1');assert.equal(a.executionConfig.reasoningEffort,'high');return {ok:true};}});
  assert.equal(result.ok,true);assert.equal(calls.length,1);assert.ok(calls[0].includes('config'));assert.ok(calls.every(a=>!a.includes('ensure')));
});
test('ensure delegates exact launcher and label to owned admission without CLI creation',async()=>{
  const f=configureFixture();
  const ensured=await run({...base,action:'ensure'},f.execute,{configuredFirstTurn:async a=>a});
  assert.equal(ensured.session,'t1');
  assert.deepEqual(ensured.argv,['fake']);
  assert.deepEqual(f.calls.map(x=>x.slice(-2)),[['config','show']]);
});
test('Codex default send owns creation without a separate CLI ensure and pins existing identity',async()=>{
  for(const autoEnsure of [undefined,true,false]){
    const record={schema:'acpx.session.v1',acpxRecordId:'r',acpSessionId:'s',name:'t1',cwd:base.cwd};
    const calls=[];
    const cli=async argv=>{
      calls.push(argv);
      if(argv.includes('config'))return {rows:[{agents:{codex:{argv:['fake']}}}]};
      return {rows:[{...record,acpSessionId:'changed'}]};
    };
    await assert.rejects(run({...base,action:'send',prompt:'hi',autoEnsure},cli,{
      configuredFirstTurn:async(a,existing)=>{assert.equal(a.executionConfig,undefined);return existing(record);},
      sharedSend:()=>assert.fail('identity mismatch'),
    }),{code:'SESSION_MISMATCH'});
    assert.ok(!calls.some(args=>args.includes('ensure')));
  }
});
const configRecord={schema:'acpx.session.v1',name:base.session,cwd:base.cwd,acpxRecordId:'r',acpSessionId:'s',agentSessionId:'a',messages:[{Agent:{}}]};
test('resume preflight keeps CLI config and session lookup errors out of the DSH wire',async()=>{
  for (const backend of ['codex','antigravity']) {
    const input={...base,backend,action:'send',prompt:'not sent'};
    const probe=()=>{throw Object.assign(Error('PRIVATE path'),{details:{rows:['PRIVATE history']}});};
    for(const [deps,code] of [[{},'CONFIGURATION_MISMATCH'],[{expectedIdentity:{}},'SESSION_STATUS_UNKNOWN']]){
      await assert.rejects(run(input,probe,deps),error=>{
        assert.equal(error.code,code);
        assert.doesNotMatch(JSON.stringify(serializeError(error)),/PRIVATE/);
        return true;
      });
    }
  }
});
function configureFixture(statusPatch={}) {
  const calls=[];
  const execute=async argv=>{calls.push(argv);return {rows:argv.includes('status')?[{action:'status_snapshot',status:'idle',acpxRecordId:'r',acpxSessionId:'s',agentSessionId:'a',...statusPatch}]:argv.includes('config')?[{agents:{codex:{argv:['fake']}}}]:[configRecord]};};
  return {calls,execute};
}
test('history-bearing idle configure uses strict control without CLI setters, ensure or prompt',async()=>{
  const f=configureFixture();let configured=0;
  const r=await run({...base,action:'configure',model:'m',reasoning_effort:'low'},f.execute,{strictConfigure:async a=>{
    configured++;assert.equal(a.record,configRecord);assert.equal(a.model,'m');assert.equal(a.reasoning_effort,'low');await a.checkIdle();return configRecord;
  }});
  assert.equal(r.ok,true);assert.equal(configured,1);assert.equal(r.session.messageCount,1);
  assert.ok(f.calls.every(argv=>!argv.includes('set')&&!argv.includes('ensure')&&!argv.includes('prompt')));
});
test('configure rejects busy/cooldown, dead, unknown and wrong native status before mutation',async()=>{
  for(const patch of [{status:'alive'},{status:'dead'},{status:'unknown'},{status:'no-session'},{status:undefined},{acpxRecordId:'other'},{acpxSessionId:'other'},{agentSessionId:'other'},{action:'unrecognized'}]) {
    const f=configureFixture(patch);
    await assert.rejects(run({...base,action:'configure',model:'m'},f.execute,{strictConfigure:async a=>{await a.checkIdle();assert.fail('must not mutate');}}),e=>['SESSION_OWNER_ACTIVE','SESSION_STATUS_UNKNOWN'].includes(e.code));
    assert.equal(f.calls.length,3);assert.ok(f.calls[2].includes('status'));
  }
});
test('failed configure lookup is a definite preflight rejection with no leaked records',async()=>{
  await assert.rejects(run({...base,action:'configure',model:'m'},async()=>{throw Object.assign(Error('PRIVATE'),{details:{message:'PRIVATE'}});},{strictConfigure:()=>assert.fail('must not configure')}),e=>e.code==='CONFIGURATION_MISMATCH' && !JSON.stringify(serializeError(e)).includes('PRIVATE'));
});
test('close distinguishes read-only lookup failure from a lost close acknowledgement',async()=>{
  const close=execute=>run({...base,action:'close'},execute);
  const timeout=()=>{throw Object.assign(Error('PRIVATE'),{code:'TIMEOUT',details:configRecord});};
  await assert.rejects(close(timeout),e=>e.code==='SESSION_STATUS_UNKNOWN' && !e.details);
  await assert.rejects(close(async()=>({rows:[{...configRecord,name:'other'}]})),{code:'SESSION_MISMATCH'});
  await assert.rejects(run({...base,action:'close'},configureFixture().execute,{configuredFirstTurn:timeout}),{code:'TIMEOUT'});
});
test('configure error is not retried or followed by prompt',async()=>{
  const f=configureFixture();let count=0;
  await assert.rejects(run({...base,action:'configure',model:'m'},f.execute,{strictConfigure:()=>{count++;throw Error('native rejected');}}),/native rejected/);
  assert.equal(count,1);assert.ok(f.calls.every(argv=>!argv.includes('ensure')&&!argv.includes('prompt')));
});
test('unverifiable mode changes are rejected',()=>assert.throws(()=>validate({...base,action:'configure',mode:'read-only'}),/not exposed/));
test('execution budget is explicit and separate from observation timeout',()=>{
  validate({...base,action:'send',prompt:'hi',timeout:180,executionTimeout:86400});
  for(const executionTimeout of [0,9,86401,'180'])assert.throws(()=>validate({...base,action:'send',prompt:'hi',executionTimeout}),/executionTimeout/);
});
test('show summary excludes conversation and commands',()=>{const r=summarizeShow({messages:[1],availableCommands:['secret'],acpx:{current_model_id:'m',config_options:[]}});assert.equal(r.messageCount,1);assert.equal(r.messages,undefined)});
test('classifies actionable ACP failures before timeout',()=>{assert.deepEqual(classifyCliError('Selected model is at capacity. Please try a different model.'),['MODEL_AT_CAPACITY','Selected model is at capacity. Please try a different model.']);assert.equal(classifyCliError('ordinary failure'),null);});

test('run injects send/store and forwards callback without real runtime or HOME trace', async () => {
  const record = configRecord;
  const observed = [], saved = [], onEvent = () => {};
  const execute = async argv => ({ rows: argv.includes('config') ? [{agents:{codex:{argv:['fake']}}}] : [record] });
  const result = await run({...base,action:'send',autoEnsure:false,prompt:'hi',onEvent},execute,{
    configuredFirstTurn:async(a,existing)=>existing(record),
    sharedSend: async a => {observed.push(a); return {ok:true,traceAvailable:true,eventWarning:'gap'};},
    saveTrace: async (a,r) => saved.push([a,r]),
  });
  assert.equal(result.eventWarning,'gap');
  assert.equal(observed[0].onEvent,onEvent);
  assert.equal(saved.length,1);
  for (const action of ['trace','summary']) {
    assert.equal(await run({...base,action},()=>assert.fail('CLI forbidden'),{readTrace:a=>a.action}),action);
  }
});
test('CLI preflight uses supported approval flags and the direct wire cannot request writes', async () => {
  const calls = [];
  const a = {...base,action:'ensure',permissions:'approve-writes'};
  await run({...a,action:'status'}, async argv => { calls.push(argv); return {rows:[]}; });
  assert.equal(calls.length, 2);
  for (const argv of calls) {
    assert.ok(argv.includes('--approve-reads'));
    assert.ok(!argv.includes('--approve-all') && !argv.includes('--approve-writes'));
    const policy = JSON.parse(argv[argv.indexOf('--permission-policy') + 1]);
    assert.deepEqual(policy.autoApprove, ['read','search','edit','delete','move']);
    assert.equal(policy.defaultAction, 'deny');
  }
  for (const permissions of ['approve-all', 'approve-writes']) {
    const frames = [];
    await handleRequest(JSON.stringify({...a, permissions, action:'send', prompt:'offline'}), {
      write: frame => frames.push(frame), withSessionLock: () => assert.fail('unauthorized admission'),
    });
    assert.equal(frames[0].code, 'PROJECT_ACCESS_DENIED');
  }
});
test('send persistence failure remains explicit on success and preserves original failure code', async () => {
  const execute = async argv => ({rows:argv.includes('config') ? [{agents:{codex:{argv:['fake']}}}] : [configRecord]});
  const saveTrace = async () => {throw Error('test persistence unavailable');};
  const result = await run({...base,action:'send',autoEnsure:false,prompt:'hi'},execute,{configuredFirstTurn:async(a,existing)=>existing(configRecord),sharedSend:async()=>({ok:true,traceAvailable:true}),saveTrace});
   assert.equal(result.traceWarning,'Trace persistence was unavailable; the execution result remains unverified.');
  await assert.rejects(run({...base,action:'send',autoEnsure:false,prompt:'hi'},execute,{configuredFirstTurn:async(a,existing)=>existing(configRecord),sharedSend:async()=>{throw Object.assign(Error('capacity'),{code:'MODEL_AT_CAPACITY',details:{traceAvailable:true}})},saveTrace}),e=>{
     assert.equal(e.code,'MODEL_AT_CAPACITY');assert.equal(e.details.traceWarning,'Trace persistence was unavailable; the execution result remains unverified.');return true;
  });
});
test('preabort rejects all CLI paths and lock creation before side effects', async () => {
  const controller=new AbortController();controller.abort();
  for(const action of ['ensure','configure','send','status','history','close','cancel','trace','summary']) {
    const a={...base,action,prompt:'hi',model:action==='configure'?'m':undefined,signal:controller.signal};
    await assert.rejects(run(a,()=>assert.fail('CLI called'),{readTrace:()=>assert.fail('store called')}),{code:'ABORTED'});
    await assert.rejects(withSessionLock(a,()=>assert.fail('lock callback called')),{code:'ABORTED'});
  }
});
test('abort after show or status prevents later CLI mutation', async () => {
  for(const abortAt of [1,2]) {
    const c=new AbortController();let calls=0;
    await assert.rejects(run({...base,action:'configure',model:'m',signal:c.signal},async()=>{
      if(++calls===abortAt)c.abort();
      return {rows:calls===1?[configRecord]:[{action:'status_snapshot',status:'idle',acpxRecordId:'r',acpxSessionId:'s',agentSessionId:'a'}]};
    }),{code:'ABORTED'});
    assert.equal(calls,abortAt);
  }
});
test('wire defaults to one final JSON and optional stream emits versioned NDJSON frames', async () => {
  for(const stream of [false,true]) {
    const frames=[];
    const ok=await handleRequest(JSON.stringify({...base,action:'send',prompt:'hi',stream}),{
      write:frame=>frames.push(JSON.stringify(frame)), withSessionLock:(_a,fn)=>fn(),
      run:async a=>{await a.onEvent?.({type:'text_delta',text:'public'});return {ok:true,text:'answer'};},
    });
    assert.equal(ok,true);
    assert.equal(frames.length,stream?2:1);
    const parsed=frames.map(x=>JSON.parse(x));
    if(stream)assert.deepEqual(parsed.map(x=>[x.schemaVersion,x.type]),[[1,'event'],[1,'result']]);
    else assert.deepEqual(parsed,[{ok:true,text:'answer'}]);
  }
});
test('wire error codes survive legacy and stream exits; invalid flags never execute', async () => {
  for(const code of ['MODEL_AT_CAPACITY','ABORTED','TIMEOUT','NATIVE_ERROR'])for(const stream of [false,true]) {
    const frames=[];
    await handleRequest(JSON.stringify({...base,action:'send',prompt:'hi',stream}),{
      write:frame=>frames.push(frame),withSessionLock:(_a,fn)=>fn(),
      run:async()=>{throw Object.assign(Error('test failure'),{code,details:{safe:true}});},
    });
    assert.equal(stream?frames[0].error.code:frames[0].code,code);
  }
  for(const patch of [{stream:'true'},{stream:1},{stream:true,action:'ensure'},{onEvent:{}},{onEvents:{}},{onEvents:null},{signal:{}}]) {
    const frames=[];
    assert.equal(await handleRequest(JSON.stringify({...base,action:'send',prompt:'hi',...patch}),{
      write:f=>frames.push(f),withSessionLock:()=>assert.fail('must not acquire lock'),
    }),false);
    assert.equal(frames.length,1);
  }
  assert.equal(serializeError(Object.assign(Error('native'),{code:123})).code,123);
});

test('history only reads exact structured records and never returns raw CLI details',async()=>{
  const record={...configRecord,messages:[{User:{content:[{Text:'hello'}]}},{Agent:{content:[{Thinking:{text:'PRIVATE'}},{Text:'answer'}]}}]};
  const read=execute=>run({...base,action:'history'},execute);
  const value=await read(async argv=>{assert.deepEqual(argv.slice(-3),['sessions','show','t1']);return {rows:[record]};});
  assert.deepEqual(value.rows[0].entries.map(x=>x.textPreview),['hello','answer']);
  assert.ok(!JSON.stringify(value).includes('PRIVATE'));
  for(const fn of [async()=>({rows:[{...record,name:'other'}]}),async()=>({rows:[record,record]}),async()=>{throw Object.assign(Error('PRIVATE'),{details:record});}]){
    await assert.rejects(read(fn),e=>e.code==='HISTORY_UNAVAILABLE' && !e.details && !JSON.stringify(serializeError(e)).includes('PRIVATE'));
  }
});
test('wire configure checks admission outside the native session lock and cannot spoof bindings',async()=>{
  const sequence=[];
  const options={withActivationAdmission:async(a,fn)=>{sequence.push('admission');return fn();},withSessionLock:async(a,fn)=>{sequence.push('lock');return fn();},run:async()=>{sequence.push('configure');return {ok:true};},write:()=>{}};
  assert.equal(await handleRequest(JSON.stringify({...base,action:'configure',model:'m'}),options),true);
  for(const key of ['expectedIdentity','expectedSelection'])assert.equal(await handleRequest(JSON.stringify({...base,action:'send',prompt:'hello',[key]:{}}),options),false);
  assert.deepEqual(sequence,['admission','lock','configure']);
});
test('approve-all does not persist a compatibility trace on success or failure',async()=>{
  for(const failure of [true,false])for(const configured of [true,false]){
    const outcome=()=>{const value={traceAvailable:true,trace:['PRIVATE']};if(failure)throw Object.assign(Error('test'),{details:value});return value;};
    let writes=0;
    const result=await run({...base,action:'send',prompt:'hello',permissions:'approve-all',...(configured?{executionConfig:{model:'m'}}:{})},configureFixture().execute,
      {saveTrace:async()=>{writes++},sharedSend:outcome,configuredFirstTurn:outcome}).catch(e=>e.details);
    assert.equal(writes,0);assert.match(result.traceWarning,/not persisted/);assert.ok(!result.traceWarning.includes('PRIVATE'));
  }
});
test('existing configured send pins lookup, configure result and final selection before dispatch',async()=>{
  for(const scenario of ['ok','first-show','configured-id','configured-model','second-show','second-agent','second-model','second-effort','second-desired','second-conflict','effort-only-model']){
    const found={...configRecord,acpx:{current_model_id:'default'}};
    const selected={...configRecord,acpx:{current_model_id:'wanted',session_options:{model:'wanted'},config_options:[{id:'model',category:'model',currentValue:'wanted'},{id:'reasoning_effort',category:'thought_level',currentValue:'high'}]}};
    const second=structuredClone(selected);
    if(scenario==='second-show')second.acpxRecordId='b';
    if(scenario==='second-agent')second.agentSessionId='other';
    if(scenario==='second-model')second.acpx.current_model_id='wrong';
    if(scenario==='second-effort')second.acpx.config_options[1].currentValue='medium';
    if(scenario==='second-desired')second.acpx.session_options.model='wrong';
    if(scenario==='second-conflict')second.acpx.config_options[0].currentValue='wrong';
    let shows=0,configs=0,sends=0;
    const execute=async argv=>{if(argv.includes('config'))return {rows:[{agents:{codex:{argv:['fake']}}}]};assert.ok(argv.includes('show'));return {rows:[shows++===0?(scenario==='first-show'?{...found,acpSessionId:'wrong'}:found):second]};};
    const request=run({...base,action:'send',prompt:'synthetic',executionConfig:{...(scenario==='effort-only-model'?{}:{model:'wanted'}),reasoningEffort:'high'}},execute,{
      configuredFirstTurn:async(a,existing)=>existing(found),strictConfigure:async()=>{configs++;if(scenario==='configured-id')return {...selected,acpSessionId:'wrong'};if(scenario==='configured-model')return found;return selected;},
      sharedSend:async(a,opts)=>{sends++;assert.deepEqual(opts.expectedSelection,{recordId:'r',nativeSessionId:'s',agentSessionId:'a',model:'wanted',reasoningEffort:'high'});assert.ok(Object.isFrozen(opts.expectedSelection));return {ok:true};},
    });
    if(scenario==='ok')assert.equal((await request).ok,true);
    else await assert.rejects(request,e=>['SESSION_MISMATCH','CONFIGURATION_MISMATCH'].includes(e.code));
    assert.equal(configs,scenario==='first-show'?0:1);assert.equal(sends,scenario==='ok'?1:0,scenario);
  }
});

test('CLI parser preserves native error codes through injected process and wire',async()=>{
  for(const code of ['NATIVE_FAILURE',-32603]) {
    const spawn=()=>{
      const child=new EventEmitter();
      child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
      setImmediate(()=>{child.stdout.end(JSON.stringify({type:'error',code,message:'native error'})+'\n');child.stderr.end();child.emit('close',1);});
      return child;
    };
    let error;
    try{await run({...base,action:'status'},undefined,{spawn,resolveAcpxPaths:()=>({cli:'fixture-cli.js'})});}catch(e){error=e;}
    assert.equal(error.code,code);
    assert.equal(serializeError(error).code,code);
  }
});
