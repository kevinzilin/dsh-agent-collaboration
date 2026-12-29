import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnose, processDiagnostics } from '../collab-core/diagnostic.mjs';
import { createCollaborationService } from '../collab-core/index.mjs';
import { loadOwnedTurnRuntime } from './owned-turn-runtime.mjs';
import { resolveAcpxPaths } from './runtime-paths.mjs';
import { settleClient } from '../../plugins/persistent-agents/shared-send.mjs';

const task = { backend:'antigravity', requestId:'PRIVATE', permissions:'approve-reads' };
test('stderr diagnostics are bounded, structured and never control the turn', t => {
  const rows = [], sink = (fd, line) => { assert.equal(fd,2); rows.push(JSON.parse(line)); };
  const secret = Object.assign(new Error('PRIVATE'), {code:'PRIVATE', stderr:'PRIVATE'});
  const inner = Object.assign(new Error('PRIVATE',{cause:secret}), {code:'EIO'});
  const failure = new AggregateError([inner,secret],'PRIVATE',{cause:inner});
  const facts = {command:join('PRIVATE','agy.exe'), nativeId:'PRIVATE', agentVersion:'PRIVATE', args:['PRIVATE'], pid:23};
  const previous=process.env.DSH_COLLAB_DEBUG;
  t.after(()=>{if(previous===undefined)delete process.env.DSH_COLLAB_DEBUG;else process.env.DSH_COLLAB_DEBUG=previous;});
  process.env.DSH_COLLAB_DEBUG='0';
  diagnose(task,'spawned',facts,undefined,sink);
  assert.equal(rows.length,0);
  diagnose(task,'client.close',facts,failure,sink);
  assert.deepEqual(rows[0].failure.children,[{code:'EIO',cause:{code:'UNKNOWN'}},{code:'UNKNOWN'}]);
  process.env.DSH_COLLAB_DEBUG='1';
  diagnose(task,'spawned',facts,undefined,sink);
  assert.equal(rows[1].requestRef,rows[0].requestRef);
  assert.equal(rows[1].executable,'agy.exe');
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE/);
  assert.doesNotThrow(()=>diagnose(task,'exit',{},failure,()=>{throw secret;}));
});

for(const [snapshot,descendantsExited] of [[false,false],[true,false],[true,true]]) {
  test('installed close with mock child snapshot='+snapshot+' descendantsExited='+descendantsExited,async t=>{
    const {J}=await loadOwnedTurnRuntime(resolveAcpxPaths().runtimeUrl);
    const observed=[];
    const client=new J({agentCommand:'offline',cwd:process.cwd(),
      observeRetirement:(stage,facts)=>observed.push([stage,facts])});
    const child=Object.assign(new EventEmitter(),{pid:2147483647,exitCode:0,signalCode:null});
    client.agent=child;
    client.agentDescendants.set(child,{capture:async()=>snapshot,signal:async()=>{},waitForExit:async()=>descendantsExited,retire(){}});
    const root=await mkdtemp(join(tmpdir(),'close-mock-'));
    let calls=0;
    const service=createCollaborationService({root,execute:async()=>{
      calls++;
      try { await client.close(); }
      catch(error) {
        assert.equal(error.message,'ACP client cleanup failed');
        assert.equal(error.cause.code,'CLEANUP_FAILED');
        diagnose(task,'client.close',{},error);
        throw error.cause;
      }
      return {ok:true,text:'ok'};
    }});
    t.after(async()=>{await service.close();await rm(root,{recursive:true,force:true});});
    const input={...task,cwd:root,session:'fixture',prompt:'PRIVATE'};
    const {jobId}=await service.send(input);
    assert.equal((await service.wait(jobId,3000)).job.state,descendantsExited?'completed':'unknown');
    assert.equal((await service.send(input)).jobId,jobId);
    if(!descendantsExited) await assert.rejects(service.send({...input,requestId:'next'}),{code:'CHANNEL_BUSY'});
    assert.equal(calls,1);
    assert.equal(observed[0][1].snapshot,snapshot);
    assert.equal(observed.at(-1)[1].exited,true);
    assert.equal(observed.at(-1)[1].descendantsExited,descendantsExited);
    for(const [stage,facts] of observed) processDiagnostics(task).observeRetirement(stage,facts);
  });
}
test('same request on parallel channels has distinct private files after host exit',async t=>{
  const root=await mkdtemp(join(tmpdir(),'diagnostic-host-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const host=spawnSync(process.execPath,['--input-type=module','-e',`
    import {createCollaborationService} from '${new URL('../collab-core/index.mjs',import.meta.url)}';
    import {diagnose} from '${new URL('../collab-core/diagnostic.mjs',import.meta.url)}';
    const root=process.argv[1];
    const service=createCollaborationService({root,execute:async a=>{
      const error=Object.assign(Error('PRIVATE'),{code:'CLEANUP_FAILED'});
      diagnose(a,'client.close',{pid:Number(a.session.slice(-1))},error);
      throw error;
    }});
    const jobs=await Promise.all(['s1','s2'].map(session=>service.send({
      cwd:root,backend:'antigravity',session,requestId:'same',prompt:'PRIVATE'
    })));
    for(const {jobId} of jobs)await service.wait(jobId,5000);
    await service.close();
    console.log(JSON.stringify(jobs.map(j=>j.jobId)));
  `,root],{encoding:'utf8',timeout:15000,env:{HOME:root,USERPROFILE:root}});
  assert.equal(host.status,0,host.stderr);
  const ids=JSON.parse(host.stdout);
  assert.notEqual(ids[0],ids[1]);
  for(const [i,id] of ids.entries()){
    const raw=await readFile(join(root,id+'.diagnostic.jsonl'),'utf8');
    assert.doesNotMatch(raw,/PRIVATE/);
    const rows=raw.trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(r=>r.stage).sort(),['client.close','job.unknown']);
    assert.ok(rows.every(r=>r.jobId===id));
    assert.equal(rows.find(r=>r.stage==='client.close').pid,i+1);
  }
});

test('checkpoint IO error remains distinct after confirmed exit',async()=>{
  const record={schema:'acpx.session.v1',cwd:process.cwd(),acpxRecordId:'record',acpSessionId:'native'};
  const client={close:async()=>{},getAgentLifecycleSnapshot:()=>({running:false}),hasActivePrompt:()=>false,hasUnresolvedPrompt:()=>false};
  const api={readRecord:async()=>record,applyLifecycleSnapshot(){},writeRecord:async()=>{throw Object.assign(new Error('PRIVATE'),{code:'ENOSPC'});}};
  await assert.rejects(settleClient({client,api,record,expected:record,controls:[],task}),{code:'ENOSPC'});
});
