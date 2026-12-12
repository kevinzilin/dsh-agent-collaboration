import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCollaboration, handleCollaborationRequest } from './collaboration-worker.mjs';
import { createCollaborationReader, createCollaborationService } from '../../integrations/collab-core/index.mjs';
import { apply } from './index.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, run) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-collab-worker-test-'));
  assert.ok(resolve(root).startsWith(resolve(tmpdir())));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, reader: createCollaborationReader({ root }),
    a: { action:'send', backend:'codex', cwd:root, session:'default', requestId:'activation-test', prompt:'public task', permissions:'deny-all', timeout:10 },
    deps: { root, run, withSessionLock: (_a, fn) => fn() } };
}

test('worker persists live public events before return, preserves raw return only in memory', async t => {
  const gate = deferred(), live = deferred();
  const f = await fixture(t, async a => {
    assert.equal(a.permissions,'deny-all'); assert.equal(a.requestId,'activation-test');
    await a.onEvent({type:'text_delta',stream:'thought',tag:'agent_thought_chunk',text:'PRIVATE_REASONING'});
    await a.onEvent({type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'public partial',rawInput:'PRIVATE_RAW'});
    live.resolve(); await gate.promise;
    return {ok:true,text:'public final',nativeSessionId:'native-fixed',recordId:'record-fixed',rawSecret:'PRIVATE_RAW',trace:[{text:'PRIVATE_TRACE'}],eventWarning:'delivery warning'};
  });
  const pending = runCollaboration(f.a,f.deps);
  await live.promise;
  const job = (await f.reader.list()).jobs[0];
  assert.equal(job.state,'running');
  const page = await f.reader.events({jobId:job.jobId});
  assert.ok(page.events.some(e=>e.kind==='message.delta'&&e.payload.text==='public partial'));
  assert.equal(JSON.stringify(page).includes('PRIVATE'),false);
  gate.resolve(); const result = await pending;
  assert.equal(result.rawSecret,'PRIVATE_RAW'); assert.equal(result.nativeSessionId,'native-fixed');
  assert.equal(result.jobId,job.jobId); assert.equal(result.channelId,job.channelId); assert.equal(result.jobState,'completed');
  const stored=await f.reader.result(job.jobId);
  assert.equal(JSON.stringify(stored).includes('PRIVATE'),false);
  assert.equal(stored.result.answer,'public final'); assert.ok(stored.result.warnings.includes('delivery warning'));
});
test('worker forwards batch callback and persists public events in batch order', async t => {
  const f = await fixture(t, async a => {
    assert.equal(typeof a.onEvents, 'function');
    await a.onEvents([
      {type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'first'},
      {type:'text_delta',stream:'thought',tag:'agent_thought_chunk',text:'PRIVATE_BATCH'},
      {type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'second'},
    ]);
    return {ok:true,text:'batch final'};
  });
  const result = await runCollaboration(f.a, f.deps);
  const page = await f.reader.events({jobId:result.jobId});
  assert.deepEqual(page.events.filter(e=>e.kind==='message.delta').map(e=>e.payload.text), ['first','second']);
  assert.equal(JSON.stringify(page).includes('PRIVATE_BATCH'), false);
  assert.equal(result.jobState, 'completed');
});
test('worker preserves original error code/details to parent but public journal excludes raw failure',async t=>{
  const f=await fixture(t,async()=>{throw Object.assign(Error('PRIVATE_ERROR'),{code:'MODEL_AT_CAPACITY',details:{raw:'PRIVATE_DETAIL',eventWarning:'event warning'}});});
  await assert.rejects(runCollaboration(f.a,f.deps),e=>{
    assert.equal(e.code,'MODEL_AT_CAPACITY');assert.equal(e.message,'PRIVATE_ERROR');assert.equal(e.details.raw,'PRIVATE_DETAIL');assert.ok(e.details.jobId);return true;
  });
  const job=(await f.reader.list()).jobs[0],stored=await f.reader.result(job.jobId);
  assert.equal(job.state,'failed');assert.equal(stored.result.error.code,'MODEL_AT_CAPACITY');
  assert.equal(JSON.stringify(stored).includes('PRIVATE'),false);
});
test('same request replays public result without execution, changed request body conflicts',async t=>{
  let calls=0; const f=await fixture(t,async()=>{calls++;return {ok:true,text:'answer',nativeSessionId:'only-in-memory'};});
  const first=await runCollaboration(f.a,f.deps),second=await runCollaboration(f.a,f.deps);
  assert.equal(first.jobId,second.jobId);assert.equal(calls,1);assert.equal(second.replayed,true);assert.equal(second.publicResultOnly,true);assert.equal(second.nativeSessionId,undefined);
  await assert.rejects(runCollaboration({...f.a,prompt:'different'},f.deps),{code:'REQUEST_CONFLICT'});
});
test('preabort performs no service admission or CLI execution',async()=>{
  const c=new AbortController();c.abort();
  await assert.rejects(runCollaboration({action:'send',backend:'codex',cwd:resolve('.'),session:'default',prompt:'hi',requestId:'req',signal:c.signal},{createService:()=>assert.fail('admission'),run:()=>assert.fail('run')}),{code:'ABORTED'});
});
test('cancel targets this job signal and remains unknown without confirmation',async t=>{
  const started=deferred(),c=new AbortController();
  const f=await fixture(t,async a=>{
    started.resolve();
    await new Promise(resolve=>a.signal.addEventListener('abort',resolve,{once:true}));
    throw Object.assign(Error('request aborted'),{code:'ABORTED'});
  });
  const pending=runCollaboration({...f.a,signal:c.signal},f.deps);
  await started.promise;c.abort();
  await assert.rejects(pending,{code:'ABORTED'});
  const job=(await f.reader.list()).jobs[0];assert.equal(job.state,'unknown');
  const events=await f.reader.events({jobId:job.jobId});
  assert.ok(events.events.some(e=>e.kind==='job.cancelling'));
  assert.equal(events.events.some(e=>e.kind==='job.cancelled'),false);
});
test('completion can win cancellation race without converting success to cancelled',async t=>{
  const started=deferred(),c=new AbortController();
  const f=await fixture(t,async a=>{started.resolve();await new Promise(resolve=>a.signal.addEventListener('abort',resolve,{once:true}));return {ok:true,text:'completed already'};});
  const pending=runCollaboration({...f.a,signal:c.signal},f.deps);await started.promise;c.abort();
  const result=await pending;assert.equal(result.ok,true);assert.equal(result.jobState,'completed');
});
test('approve-all records only metadata, preserves approval and executes identical requests once',async t=>{
  let calls=0;
  const f=await fixture(t,async input=>{
    calls++;
    assert.equal(input.permissions,'approve-all');assert.equal(input.prompt,'PRIVATE prompt');
    assert.equal(input.onEvent,undefined);assert.equal(input.onEvents,undefined);
    return {ok:true,text:'PRIVATE answer',trace:[{text:'PRIVATE trace'}],warnings:['PRIVATE warning'],limitations:['PRIVATE limitation']};
  });
  const a={...f.a,permissions:'approve-all',prompt:'PRIVATE prompt'};
  const first=await runCollaboration(a,f.deps), replay=await runCollaboration(a,f.deps);
  assert.equal(first.text,'PRIVATE answer');assert.equal(first.jobState,'completed');
  assert.equal(first.metadataOnly,true);assert.match(first.monitorUnavailable,/approve-all/);
  assert.equal(replay.jobId,first.jobId);assert.equal(replay.text,'');assert.equal(replay.replayed,true);
  assert.equal(replay.publicResultOnly,true);assert.equal(replay.metadataOnly,true);
  assert.doesNotMatch(JSON.stringify(replay),/PRIVATE/);
  const page=await f.reader.events({jobId:first.jobId});
  assert.ok(page.events.every(e=>!e.kind.startsWith('message.')&&!e.kind.startsWith('tool.')));
  assert.equal((await f.reader.result(first.jobId)).result.answer,'');
  assert.doesNotMatch(await readFile(join(f.root,'jobs',first.jobId+'.jsonl'),'utf8'),/PRIVATE/);
  for(const patch of [{permissions:'approve-reads'},{prompt:'different'},{executionConfig:{model:'another'}}]) {
    await assert.rejects(runCollaboration({...a,...patch},f.deps),{code:'REQUEST_CONFLICT'});
  }
  assert.equal(calls,1);
});

test('approve-all cannot reuse a normal request, bypass unknown, or elevate an MCP request',async t=>{
  let calls=0;
  const f=await fixture(t,async()=>{calls++;throw Object.assign(Error('PRIVATE'),{code:'SESSION_OUTCOME_UNKNOWN'});});
  await assert.rejects(runCollaboration(f.a,f.deps),{code:'SESSION_OUTCOME_UNKNOWN'});
  const a={...f.a,permissions:'approve-all'};
  await assert.rejects(runCollaboration(a,f.deps),{code:'REQUEST_CONFLICT'});
  await assert.rejects(runCollaboration({...a,requestId:'new'},f.deps),{code:'CHANNEL_BUSY'});
  await assert.rejects(runCollaboration({...a,session:'another'},{...f.deps,sourceBackend:'antigravity'}),{code:'INVALID_INPUT'});
  assert.equal(calls,1);
});

test('unknown approve-all preserves original error only in memory and blocks subsequent sends',async t=>{
  let calls=0;
  const f=await fixture(t,async()=>{calls++;throw Object.assign(Error('PRIVATE failure'),{code:'TIMEOUT',details:{raw:'PRIVATE details',eventWarning:'PRIVATE warning'}});});
  const a={...f.a,permissions:'approve-all',prompt:'PRIVATE prompt'};
  await assert.rejects(runCollaboration(a,f.deps),e=>e.code==='TIMEOUT'&&e.details.raw==='PRIVATE details'&&e.details.metadataOnly===true);
  const [job]=(await f.reader.list()).jobs;
  assert.equal(job.state,'unknown');
  assert.doesNotMatch(await readFile(join(f.root,'jobs',job.jobId+'.jsonl'),'utf8'),/PRIVATE/);
  await assert.rejects(runCollaboration(a,f.deps),e=>e.details.replayed&&!JSON.stringify(e).includes('PRIVATE'));
  for(const permissions of ['approve-all','deny-all'])await assert.rejects(runCollaboration({...a,permissions,requestId:'next'},f.deps),{code:'CHANNEL_BUSY'});
  assert.equal(calls,1);
});

for(const permissions of ['approve-all','approve-reads'])test(`aborting a ${permissions} replay detaches without cancelling the original job`,async t=>{
  const live=deferred(), gate=deferred(), observed=deferred(), c=new AbortController();let calls=0,originalSignal;
  const f=await fixture(t,async input=>{calls++;originalSignal=input.signal;live.resolve();await gate.promise;return {ok:true,text:'PRIVATE answer'};});
  const a={...f.a,permissions};
  const first=runCollaboration(a,f.deps);await live.promise;
  try {
    await assert.rejects(runCollaboration({...f.a,requestId:'other'},f.deps),{code:'CHANNEL_BUSY'});
    const replay=runCollaboration({...a,signal:c.signal},{...f.deps,createService:options=>{
      const service=createCollaborationService(options);
      return {...service,wait:async(...args)=>{observed.resolve();return service.wait(...args);},cancel:()=>assert.fail('observer cannot cancel')};
    }});
    await observed.promise;c.abort();await assert.rejects(replay,{code:'ABORTED'});
    assert.equal(originalSignal.aborted,false);assert.equal((await f.reader.list()).jobs[0].state,'running');
    assert.equal(calls,1);
  } finally {gate.resolve();assert.equal((await first).jobState,'completed');}
});
test('worker wire remains one JSON and preserves failure code and raw details',async()=>{
  const frames=[];
  assert.equal(await handleCollaborationRequest(JSON.stringify({action:'send',backend:'codex',cwd:resolve('.'),prompt:'hi',requestId:'req'}),{
    write:v=>frames.push(v),runCollaboration:async()=>{throw Object.assign(Error('failure'),{code:'TIMEOUT',details:{raw:'parent-only'}});},
  }),false);
  assert.deepEqual(frames,[{ok:false,error:'failure',code:'TIMEOUT',details:{raw:'parent-only'}}]);
});

async function pluginFixture(response={ok:true,text:'answer'}) {
  let provider;const tools=[],spawns=[],inputs=[];const done=deferred();
  const child={stdin:{write:text=>inputs.push(text),end:text=>inputs.push(text)},done:done.promise,collected:{stdout:{readFrom:()=>({text:JSON.stringify(response),lossy:false})}},terminate(){},async waitForExit(){}};
  await apply({subagents:{registerProvider:p=>{provider=p;}},tools:{register:t=>tools.push(t)},subprocess:{spawn:spec=>{spawns.push(spec);return child;}},workingDirectory:{ensure:async()=>resolve('.')}},
    {runtimeDir:resolve('.'),node:process.execPath},{defineTool:t=>t,subprocessRunHandle:options=>options});
  return {provider,tools,spawns,inputs,done};
}
test('DSH provider selects worker once with stable activation requestId; control keeps runner',async()=>{
  const f=await pluginFixture();const c=new AbortController();
  const handle=await f.provider.start({agentOptions:{backend:'codex',session:'default',permissions:'deny-all'},cwd:resolve('.'),prompt:[{type:'text',text:'hello'}],signal:c.signal});
  assert.ok(f.spawns[0].argv[1].endsWith('collaboration-worker.mjs'));
  assert.equal(f.spawns[0].env.ELECTRON_RUN_AS_NODE,'1');
  const a=JSON.parse(f.inputs[0]);assert.match(a.requestId,/^[0-9a-f-]{36}$/);assert.equal(a.prompt,'hello');assert.equal(a.session,'default');
  handle.requestCancel();handle.requestCancel();assert.equal(f.inputs.length,2);assert.equal(f.inputs[1],'{"cancel":true}\n');
  f.done.resolve({exitCode:0});assert.equal((await handle.result).stopReason,'completed');
  const g=await pluginFixture({ok:true,rows:[]});
  const task=g.tools.find(t=>t.name==='external_session').execute({backend:'codex',action:'status'},{agent:'test',signal:new AbortController().signal});
  await new Promise(resolve=>setImmediate(resolve));assert.ok(g.spawns[0].argv[1].endsWith('runner.mjs'));g.done.resolve({exitCode:0});await task;
});
test('DSH control entry rejects sends, root/approval injection and forwards only configure fields',async()=>{
  const f=await pluginFixture({ok:true,action:'configured'});
  const command=f.tools.find(t=>t.name==='external_session');
  const exec={agent:'test',signal:new AbortController().signal};
  const args={action:'configure',backend:'codex',session:'original',model:'native'};
  for(const patch of [{action:'send',prompt:'injected'},{permissions:'approve-all'},{root:resolve('.')},{metadataOnly:true},{trustedContext:{metadataOnly:true}}]) {
    await assert.rejects(command.execute({...args,...patch},exec),/Invalid persistent session control/);
  }
  assert.equal(f.spawns.length,0);
  const pending=command.execute(args,exec);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.spawns.length,1);assert.ok(f.spawns[0].argv[1].endsWith('runner.mjs'));
  assert.deepEqual(JSON.parse(f.inputs[0]),{...args,cwd:resolve('.'),timeout:60});
  f.done.resolve({exitCode:0});assert.equal((await pending).action,'configured');
});
test('DSH provider preabort spawns nothing and restores error.code across control exit',async()=>{
  const f=await pluginFixture();const c=new AbortController();c.abort();
  await assert.rejects(f.provider.start({signal:c.signal}),{name:'AbortError'});assert.equal(f.spawns.length,0);
  const g=await pluginFixture({ok:false,error:'capacity',code:'MODEL_AT_CAPACITY',details:{jobId:'job-test'}});
  const task=g.tools.find(t=>t.name==='external_session').execute({backend:'codex',action:'status'},{agent:'test',signal:new AbortController().signal});
  g.done.resolve({exitCode:1});await assert.rejects(task,{code:'MODEL_AT_CAPACITY'});
});

test('monitor close failure cannot replace the original runner error code/details',async t=>{
  const f=await fixture(t,async()=>{throw Object.assign(Error('native failure'),{code:'AUTHENTICATION_FAILED',details:{raw:'parent detail'}});});
  await assert.rejects(runCollaboration(f.a,{...f.deps,createService:options=>{
    const service=createCollaborationService(options);
    return {...service,close:async()=>{await service.close();throw Error('cleanup issue');}};
  }}),e=>{
    assert.equal(e.code,'AUTHENTICATION_FAILED');assert.equal(e.details.raw,'parent detail');assert.match(e.details.monitorWarning,/cleanup/);return true;
  });
});
test('worker serialized protocol refuses stream and injected callback objects before execute',async()=>{
  for(const patch of [{stream:true},{stream:'true'},{onEvent:{}},{onEvents:{}},{onEvents:null},{signal:{}},{metadataOnly:true},{trustedContext:{metadataOnly:true}},{sourceBackend:'dsh'},{root:resolve('.')}]) {
    const frames=[];
    assert.equal(await handleCollaborationRequest(JSON.stringify({action:'send',backend:'codex',cwd:resolve('.'),prompt:'hi',requestId:'req',...patch}),{
      write:v=>frames.push(v),runCollaboration:()=>assert.fail('execution forbidden'),
    }),false);
    assert.equal(frames.length,1);assert.equal(frames[0].ok,false);
  }
});

test('environment root is shared with monitor and explicit test root wins; relative roots fail',async t=>{
  const previous=process.env.DSH_COLLAB_ROOT;
  try {
    const f=await fixture(t,async()=>({ok:true,text:'test'}));
    process.env.DSH_COLLAB_ROOT=f.root;
    const {root:ignored,...deps}=f.deps;
    const result=await runCollaboration(f.a,deps);
    assert.equal((await f.reader.status(result.jobId)).state,'completed');
    process.env.DSH_COLLAB_ROOT='relative-root-is-invalid';
    await assert.rejects(runCollaboration({...f.a,requestId:'env-invalid'},deps),{code:'INVALID_ROOT'});
    const explicit=await runCollaboration({...f.a,requestId:'explicit-valid'},f.deps);
    assert.equal(explicit.jobState,'completed');
  } finally {
    if(previous===undefined)delete process.env.DSH_COLLAB_ROOT;
    else process.env.DSH_COLLAB_ROOT=previous;
  }
});
