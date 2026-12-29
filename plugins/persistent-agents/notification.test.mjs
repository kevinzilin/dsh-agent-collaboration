import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { apply } from './index.js';
import { runBatch } from './batch.mjs';
import { runCollaboration, handleCollaborationRequest } from './collaboration-worker.mjs';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';
import { notificationOf } from '../../integrations/collab-core/wait-jobs.mjs';

const task = session => ({ backend:'codex', session, prompt:'private prompt', description:session });
async function fixture(t, spawn) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-notifications-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const tools = new Map(), activations = [];
  const exec = {agent:{id:'parent'},signal:new AbortController().signal};
  let provider;
  await apply({
    tools:{register:tool=>tools.set(tool.name,tool)}, subprocess:{spawn},
    workingDirectory:{ensure:async()=>root},
    subagents:{
      registerProvider:p=>{provider=p;},
      startActivation:async spec=>{activations.push(spec);return {name:'handle'};}
    }
  },{runtimeDir:root,node:process.execPath},{root,defineTool:t=>t,subprocessRunHandle:h=>h,
    accessDeps:{projectAccess:async()=>({cwd:root,develop:false,full:false})}});
  return {root,activations,call:(name,args)=>tools.get(name).execute(args,exec),
    async start(){
      const spec=activations[0];
      assert.equal(spec.delivery,'parent');
      assert.equal(spec.provider,'local-persistent-acpx');
      return provider.start(spec);
    }};
}

for (const state of ['completed','failed','cancelled','unknown']) {
  test('parent receives a bounded notification for '+state,async t=>{
    const refs={jobId:'job-test',jobState:state};
    const frame=state==='completed'||state==='unknown'?{ok:true,...refs,text:'original answer'}:
      {ok:false,code:'EXECUTION_FAILED',details:{...refs,raw:'private'}};
    const f=await fixture(t,()=>({stdin:{write(){}},done:Promise.resolve({exitCode:frame.ok?0:1}),
      collected:{stdout:{readFrom:()=>({text:JSON.stringify(frame)})}}}));
    await f.call('external_subagent_send',task('one'));
    const result=await (await f.start()).result;
    const value=JSON.parse(result.output[0].text);
    assert.deepEqual(value.notification,notificationOf({jobId:refs.jobId,state}));
    assert.equal(result.stopReason,state==='completed'?'completed':'error');
    if(state==='unknown')assert.match(result.diagnostic,/unknown.*Do not resubmit/);
    if(frame.ok)assert.equal(value.text,frame.text);
    assert.doesNotMatch(JSON.stringify(value),/private/);
  });
}

test('result reads public DSH ACP jobs only',async t=>{
  const f=await fixture(t,()=>assert.fail('no worker'));
  for(const [sourceBackend,transport] of [['dsh','acp'],['antigravity','acp'],['dsh','desktop-bridge']]){
    const service=createCollaborationService({root:f.root,trustedContext:{sourceBackend,transport},
      execute:async()=>({ok:true,text:'public',raw:'private'})});
    try {
      const requestId=sourceBackend+'-'+transport;
      const {jobId}=await service.send({backend:'codex',cwd:f.root,session:requestId,requestId,prompt:'read'});
      await service.wait(jobId,3000);
      const read=f.call('external_subagent_result',{jobId});
      if(requestId==='dsh-acp'){
        const value=await read;
        assert.equal(value.state,'completed');
        assert.equal(value.result.answer,'public');
        assert.doesNotMatch(JSON.stringify(value),/private/);
      }else await assert.rejects(read,{code:'JOB_NOT_FOUND'});
    }finally{await service.close();}
  }
});

test('batch validates before starting and isolates dispatch failures from ALL',async()=>{
  for(const [items,mode] of [[[]], [null], [Array(9)], [[1],'invalid']])
    await assert.rejects(runBatch({items,mode,startItem:()=>assert.fail()}),TypeError);
  const started=[];
  const result=await runBatch({items:['A','B','C'],startItem:async id=>{
    started.push(id);
    if(id==='B')throw Error('private dispatch details');
    await Promise.resolve();
    assert.equal(started.length,3);
    return {jobId:id};
  },reader:{status:async id=>({state:id==='A'?'completed':'failed',answer:'private'})}});
  assert.equal(result.timedOut,false);
  assert.equal(result.mode,'all');
  assert.deepEqual(result.pendingJobIds,[]);
  assert.deepEqual(result.notifications.map(n=>n.state).sort(),['completed','failed','failed']);
  assert.doesNotMatch(JSON.stringify(result),/private/);
});

test('batch shares send authorization before activation',async t=>{
  const f=await fixture(t,()=>assert.fail());
  for(const patch of [{permissions:'approve-all'},{permissionMode:'write'},{access:'develop'},{access:'full'}]){
    await assert.rejects(f.call('external_subagent_batch',{tasks:[task('A'),{...task('B'),...patch}]}),
      patch.access?{code:'PROJECT_ACCESS_DENIED'}:/Use access only/);
  }
  assert.equal(f.activations.length,0);
});

test('one ANY activation wakes before B finishes, disposal leaves B running', {timeout:10000},async t=>{
  const gate=Promise.withResolvers(), workers=[], frames=[], inputs=[];
  let cancelled=false;
  const f=await fixture(t,spec=>{
    assert.equal(spec.argv.at(-1),'--receipt');
    assert.equal(spec.stdio.stderr,'pipe');
    const stderr=new PassThrough();
    const stdin=new PassThrough();
    stdin.once('data',line=>{
      inputs.push(JSON.parse(line));
      workers.push(handleCollaborationRequest(line,{
        write:frame=>frames.push(frame),
        onAccepted:id=>stderr.write('accepted:'+id+'\n'),
        runCollaboration:(a,options)=>runCollaboration(a,{...options,root:f.root,withSessionLock:(_,fn)=>fn(),
          run:async args=>{
            if(args.session==='B')await gate.promise;
            return {ok:true,text:'private answer '+args.session};
          }})
      }).finally(()=>stderr.end()));
    });
    return {stderr,stdin,done:new Promise(resolve=>stderr.on('end',resolve)),terminate(){cancelled=true;}};
  });
  try{
    const handle=await f.call('external_subagent_batch',{tasks:[task('A'),task('B')],mode:'any',timeout:5});
    assert.deepEqual(handle,{kind:'activation',name:'handle'});
    assert.equal(f.activations.length,1);
    const activation=await f.start();
    const result=await activation.result;
    await activation.dispose();
    assert.equal(result.stopReason,'completed');
    assert.doesNotMatch(JSON.stringify(result),/private/);
    const value=JSON.parse(result.output[0].text);
    assert.equal(value.notifications.length,1);
    assert.equal(value.notifications[0].state,'completed');
    assert.equal(value.pendingJobIds.length,1);
    assert.equal(cancelled,false);
    assert.equal(inputs.length,2);
    assert.ok(inputs.every(a=>a.hostSessionId==='parent'));
    gate.resolve();
    await Promise.all(workers);
    assert.equal(frames.length,2);
    const final=await f.call('external_subagent_result',{jobId:value.pendingJobIds[0]});
    assert.equal(final.result.answer,'private answer B');
  }finally{gate.resolve();await Promise.all(workers);}
});

test('timeout returns pending IDs without cancelling execution',async()=>{
  let cancelled=false;
  const result=await runBatch({items:['B'],timeoutMs:10,
    startItem:jobId=>({jobId,cancel(){cancelled=true;}}),
    reader:{status:async()=>({state:'running'}),cancel(){cancelled=true;}}});
  assert.deepEqual(result,{timedOut:true,mode:'all',notifications:[],pendingJobIds:['B']});
  assert.equal(cancelled,false);
});
