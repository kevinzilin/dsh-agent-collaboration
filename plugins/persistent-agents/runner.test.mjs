import {test} from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {run,validate,summarizeShow,classifyCliError,handleRequest,serializeError,withSessionLock} from './runner.mjs';
const base = {backend:'codex', session:'t1', cwd:process.cwd()};
const send = {...base,action:'send',prompt:'hello'};
const launch = {resolveCodexLaunchPaths:() => ({codexPath:process.execPath})};

test('configuration preflight preserves runtime failures without exposing paths',async()=>{
  for(const code of ['DEPENDENCY_MISSING','RUNTIME_VERSION_UNSUPPORTED','RUNTIME_MODULE_MISMATCH']){
    const probe=()=>{throw Object.assign(Error('PRIVATE'),{code,details:{message:'PRIVATE'}});};
    await assert.rejects(run({...base,action:'configure',model:'m'},undefined,{resolveCodexLaunchPaths:probe}),error=>{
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
  const executionConfig = {model:'m',reasoningEffort:'high'};
  const seen = [], onEvent = () => {};
  const lifecycle = {sendTurn(input) {
    seen.push(input);
    return {ok:true,traceAvailable:true,eventWarning:'gap'};
  }};
  const saved = [];
  const result = await run({...send,executionConfig,onEvent,timeout:10,executionTimeout:3600},undefined,
    {...launch,lifecycle,saveTrace:(a,r)=>saved.push(r)});
  assert.equal(result.eventWarning,'gap');
  assert.equal(saved.length,1);
  assert.equal(seen.length,1);
  assert.deepEqual(seen[0].executionConfig,executionConfig);
  assert.equal(seen[0].onEvent,onEvent);
  assert.equal(seen[0].timeout,10);
  assert.equal(seen[0].executionTimeout,3600);
  assert.deepEqual(seen[0].argv,[process.execPath,join(process.cwd(),'integrations/acpx/codex-launch.mjs')]);
});

test('controls dispatch directly and public reads need no installed agent',async t=>{
  const root=await mkdtemp(join(tmpdir(),'runner-controls-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const invoke = (action,patch={},deps={}) => run({...base,action,...patch},undefined,{sessionRoot:root,root,...deps});
  const ensured = await withSessionLock({...base,action:'ensure'},()=>invoke('ensure',{},launch),{sessionRoot:root});
  assert.equal(ensured.rows[0].created,true);
  const recordId = ensured.rows[0].recordId;
  assert.equal((await invoke('ensure',{},launch)).rows[0].created,false);
  const configureSession = input => ({model:input.model});
  assert.equal((await invoke('configure',{model:'neon'},{...launch,lifecycle:{configureSession}})).model,'neon');
  await assert.rejects(invoke('configure'),{code:'INVALID_INPUT'});
  await assert.rejects(invoke('ensure',{model:'neon'}),/configure/);
  const offline={resolveCodexLaunchPaths:()=>assert.fail('no launch'),readTrace:a=>a.action};
  const history = await invoke('history',{limit:8},offline);
  assert.equal(history.rows[0].limit,8);
  assert.equal(history.rows[0].id,recordId);
  const {session} = await invoke('status',{},offline);
  assert.equal(session.recordId,recordId);
  assert.equal(session.cwd,base.cwd);
  assert.equal((await invoke('close',{},launch)).rows[0].recordId,recordId);
  assert.equal((await invoke('status',{},offline)).session.closed,true);
  for (const action of ['trace','summary']) assert.equal(await invoke(action,{},offline),action);
  await assert.rejects(invoke('cancel',{},offline),{code:'NO_ACTIVE_JOB'});
});

test('unverifiable mode changes are rejected',()=>assert.throws(()=>validate({...base,action:'configure',mode:'read-only'}),/not exposed/));
test('execution budget is explicit and separate from observation timeout',()=>{
  validate({...base,action:'send',prompt:'hi',timeout:180,executionTimeout:86400});
  for(const executionTimeout of [0,9,86401,'180'])assert.throws(()=>validate({...base,action:'send',prompt:'hi',executionTimeout}),/executionTimeout/);
});
test('show summary excludes conversation and commands',()=>{
  const summary = summarizeShow({name:'demo',recordId:'r',state:'idle',history:[{textPreview:'PRIVATE'}],launcher:['PRIVATE']});
  assert.equal(summary.recordId,'r');
  assert.doesNotMatch(JSON.stringify(summary),/PRIVATE/);
});
test('classifies actionable ACP failures before timeout',()=>{assert.deepEqual(classifyCliError('Selected model is at capacity. Please try a different model.'),['MODEL_AT_CAPACITY','Selected model is at capacity. Please try a different model.']);assert.equal(classifyCliError('ordinary failure'),null);});

test('direct wire cannot request writes', async () => {
  const a = base;
  for (const permissions of ['approve-all', 'approve-writes']) {
    const frames = [];
    await handleRequest(JSON.stringify({...a, permissions, action:'send', prompt:'offline'}), {
      write: frame => frames.push(frame), withSessionLock: () => assert.fail('unauthorized admission'),
    });
    assert.equal(frames[0].code, 'PROJECT_ACCESS_DENIED');
  }
});
test('send persistence failure remains explicit on success and preserves original failure code', async () => {
  const saveTrace=()=>{throw Error('not writable');};
  const invoke=sendTurn=>run(send,undefined,{...launch,lifecycle:{sendTurn},saveTrace});
  const result=await invoke(()=>({ok:true,traceAvailable:true}));
  assert.match(result.traceWarning,/unavailable/);
  await assert.rejects(invoke(()=>{throw Object.assign(Error('capacity'),{code:'MODEL_AT_CAPACITY',details:{traceAvailable:true}});}),e=>{
    assert.equal(e.code,'MODEL_AT_CAPACITY');
    assert.match(e.details.traceWarning,/unavailable/);
    return true;
  });
});
test('preabort rejects all actions and lock creation before side effects', async () => {
  const controller=new AbortController();controller.abort();
  for(const action of ['ensure','configure','send','status','history','close','cancel','trace','summary']) {
    const a={...base,action,prompt:'hi',model:action==='configure'?'m':undefined,signal:controller.signal};
    await assert.rejects(run(a,()=>assert.fail('CLI called'),{readTrace:()=>assert.fail('store called')}),{code:'ABORTED'});
    await assert.rejects(withSessionLock(a,()=>assert.fail('lock callback called')),{code:'ABORTED'});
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

test('wire configure checks admission outside the native session lock and cannot spoof bindings',async()=>{
  const sequence=[];
  const options={withActivationAdmission:async(a,fn)=>{sequence.push('admission');return fn();},withSessionLock:async(a,fn)=>{sequence.push('lock');return fn();},run:async()=>{sequence.push('configure');return {ok:true};},write:()=>{}};
  assert.equal(await handleRequest(JSON.stringify({...base,action:'configure',model:'m'}),options),true);
  for(const key of ['expectedIdentity','expectedSelection','argv'])assert.equal(await handleRequest(JSON.stringify({...base,action:'send',prompt:'hello',[key]:{}}),options),false);
  assert.deepEqual(sequence,['admission','lock','configure']);
});
test('approve-all does not persist a compatibility trace on success or failure',async()=>{
  for(const failure of [true,false])for(const configured of [true,false]){
    const outcome=()=>{const value={traceAvailable:true,trace:['PRIVATE']};if(failure)throw Object.assign(Error('test'),{details:value});return value;};
    let writes=0;
    const result=await run({...base,action:'send',prompt:'hello',permissions:'approve-all',...(configured?{executionConfig:{model:'m'}}:{})},undefined,
      {...launch,saveTrace:async()=>{writes++},lifecycle:{sendTurn:outcome}}).catch(e=>e.details);
    assert.equal(writes,0);assert.match(result.traceWarning,/not persisted/);assert.ok(!result.traceWarning.includes('PRIVATE'));
  }
});
