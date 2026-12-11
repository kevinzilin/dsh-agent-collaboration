import {test} from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {run,validate,summarizeShow,classifyCliError,handleRequest,serializeError,withSessionLock} from './runner.mjs';
const isolated = { sharedSend: async () => { throw Object.assign(Error('mock identity changed'), { code: 'SESSION_MISMATCH', details: { traceAvailable: true, trace: [] } }); }, saveTrace: async () => {} };
const base={backend:'codex',session:'t1',cwd:'C:\\work'};
test('reject invalid backend and session',()=>{assert.throws(()=>validate({...base,action:'ensure',backend:'other'}));assert.throws(()=>validate({...base,action:'ensure',session:'../oops'}));});
test('configuration never combined with send',()=>assert.throws(()=>validate({...base,action:'send',prompt:'hi',model:'x'})));
test('ensure uses named session and argv',async()=>{const calls=[];await run({...base,action:'ensure'},async a=>(calls.push(a),{ok:true,rows:[]}));assert.deepEqual(calls[0].slice(-4),['sessions','ensure','--name','t1']);assert.deepEqual(calls[1].slice(-3),['sessions','show','t1']);});
test('send defaults to autoEnsure for persistent sessions',async()=>{const calls=[];const record={schema:'acpx.session.v1',acpxRecordId:'r',acpSessionId:'s',name:'t1',cwd:'C:\\work',messages:[],acpx:{session_origin:'new'}};const fake=async argv=>{calls.push(argv);if(argv.includes('config')&&argv.includes('show'))return {rows:[{agents:{codex:{argv:['node','codex']}}}]};if(argv.includes('sessions')&&argv.includes('show'))return {rows:[record]};if(argv.includes('status'))return {rows:[]};return {rows:[]};};await assert.rejects(run({...base,action:'send',prompt:'hi'},fake,isolated),/identity changed/);assert.deepEqual(calls.slice(0,2).map(a=>a.slice(-3)),[['ensure','--name','t1'],['sessions','show','t1']]);});
test('send autoEnsure creates only when persistent default is absent',async()=>{const calls=[];const record={schema:'acpx.session.v1',acpxRecordId:'r',acpSessionId:'s',name:'t1',cwd:'C:\\work',messages:[],acpx:{session_origin:'new'}};const fake=async a=>{calls.push(a);if(a.includes('config')&&a.includes('show'))return {rows:[{agents:{codex:{argv:['node','codex']}}}]};if(a.includes('sessions')&&a.includes('show'))return {rows:[record]};if(a.includes('status'))return {rows:[]};return {rows:[]};};await assert.rejects(run({...base,action:'send',autoEnsure:true,prompt:'hi'},fake,isolated),/identity changed/);assert.deepEqual(calls.slice(0,2).map(a=>a.slice(-3)),[['ensure','--name','t1'],['sessions','show','t1']]);});
const configRecord={schema:'acpx.session.v1',name:base.session,cwd:base.cwd,acpxRecordId:'r',acpSessionId:'s',agentSessionId:'a',messages:[{Agent:{}}]};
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
    await assert.rejects(run({...base,action:'configure',model:'m'},f.execute,{strictConfigure:()=>assert.fail('must not mutate')}));
    assert.equal(f.calls.length,2);
  }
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
  const record = {schema:'acpx.session.v1', cwd:base.cwd};
  const observed = [], saved = [], onEvent = () => {};
  const execute = async argv => ({ rows: argv.includes('config') ? [{agents:{codex:{argv:['fake']}}}] : [record] });
  const result = await run({...base,action:'send',prompt:'hi',onEvent},execute,{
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
test('send persistence failure remains explicit on success and preserves original failure code', async () => {
  const execute = async argv => ({rows:argv.includes('config') ? [{agents:{codex:{argv:['fake']}}}] : [{schema:'acpx.session.v1',cwd:base.cwd}]});
  const saveTrace = async () => {throw Error('test persistence unavailable');};
  const result = await run({...base,action:'send',prompt:'hi'},execute,{sharedSend:async()=>({ok:true,traceAvailable:true}),saveTrace});
  assert.equal(result.traceWarning,'test persistence unavailable');
  await assert.rejects(run({...base,action:'send',prompt:'hi'},execute,{sharedSend:async()=>{throw Object.assign(Error('capacity'),{code:'MODEL_AT_CAPACITY',details:{traceAvailable:true}})},saveTrace}),e=>{
    assert.equal(e.code,'MODEL_AT_CAPACITY');assert.equal(e.details.traceWarning,'test persistence unavailable');return true;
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

test('CLI parser preserves native error codes through injected process and wire',async()=>{
  for(const code of ['NATIVE_FAILURE',-32603]) {
    const spawn=()=>{
      const child=new EventEmitter();
      child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
      setImmediate(()=>{child.stdout.end(JSON.stringify({type:'error',code,message:'native error'})+'\n');child.stderr.end();child.emit('close',1);});
      return child;
    };
    let error;
    try{await run({...base,action:'history'},undefined,{spawn,resolveAcpxPaths:()=>({cli:'fixture-cli.js'})});}catch(e){error=e;}
    assert.equal(error.code,code);
    assert.equal(serializeError(error).code,code);
  }
});
