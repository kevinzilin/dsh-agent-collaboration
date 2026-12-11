import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
test('approve-all bypass is explicit and never downgrades permissions or creates core',async()=>{
  const a={action:'send',backend:'codex',cwd:resolve('.'),session:'default',prompt:'hi',requestId:'req',permissions:'approve-all'};
  const result=await runCollaboration(a,{createService:()=>assert.fail('core must not be created'),withSessionLock:(_a,fn)=>fn(),run:async input=>{assert.equal(input.permissions,'approve-all');return {ok:true,text:'legacy'};}});
  assert.match(result.monitorUnavailable,/approve-all/);assert.equal(result.jobId,undefined);
  await assert.rejects(runCollaboration(a,{withSessionLock:(_a,fn)=>fn(),run:async()=>{throw Object.assign(Error('failure'),{code:'TIMEOUT'});}}),e=>e.code==='TIMEOUT'&&Boolean(e.details.monitorUnavailable));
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
  for(const patch of [{stream:true},{stream:'true'},{onEvent:{}},{onEvents:{}},{onEvents:null},{signal:{}}]) {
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
