import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createPublicCollector } from './projection.mjs';
import { createCollaborationService, createCollaborationReader } from '../collab-core/index.mjs';
import { readAPI } from '../../plugins/collaboration-monitor/worker-api.mjs';
import { WINDOWS_GRANT_WARNING, summarizeSnapshot } from '../collab-core/observation-details.mjs';
import { observationPresentation } from '../collab-monitor-ui/runtime.mjs';

const cwd = 'D:\\repo\\example';
const detail = `Error: sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(${cwd}). The command did not run; check that the current user can change permissions on the workspace. PRIVATE`;
const call = {sessionUpdate:'tool_call', toolCallId:'one', title:'pwsh', kind:'other', status:'in_progress', rawInput:{command:'PRIVATE'}};
const finish = {sessionUpdate:'tool_call_update', toolCallId:'one', status:'failed', content:[{type:'content',content:{type:'text',text:detail}}]};
const answer = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});

test('only a failed, public, paired DSH pwsh result for the exact workspace is diagnostic evidence', async () => {
  const collect = async (start, result, path=cwd) => {
    const c = createPublicCollector(undefined,path);
    if(start)c.update(start);
    c.update(result);
    return c.result();
  };
  for(const events of [[null,finish],[{...call,title:'read'},finish],[{...call,kind:'read'},finish],[call,finish,cwd+'2'],[call,{...finish,status:'completed'}],
    [call,{...finish,toolCallId:'two'}],[call,{...finish,_meta:{origin:'analysis'}}],[call,answer(detail)],
    [call,{...finish,content:[{type:'content',content:{type:'text',text:'command output: '+detail}}]}]]) {
    const result = await collect(...events);
    assert.equal(result.warnings,undefined);
    assert.notEqual(result.taskFailure,'WINDOWS_WORKSPACE_GRANT_DENIED');
  }
  const result = await collect(call,finish,cwd.toLowerCase());
  assert.equal(result.taskFailure,'WINDOWS_WORKSPACE_GRANT_DENIED');
  assert.deepEqual(result.warnings,[WINDOWS_GRANT_WARNING]);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|grantWrite|example/);
  const partial = createPublicCollector(undefined,cwd);
  partial.update(call); partial.update(finish);
  const unfinished = await partial.result({complete:false});
  assert.equal(unfinished.taskFailure,undefined);
  assert.deepEqual(unfinished.warnings,[WINDOWS_GRANT_WARNING]);
});

test('native Windows grant refusal survives durable result projection, without hiding a report or inventing a gap', async t => {
  const root=await mkdtemp(join(tmpdir(),'dsh-win-acl-test-'));
  const svc=createCollaborationService({root,trustedContext:{sourceBackend:'codex',transport:'acp'},
    execute:async (input,{onEvent})=>{
      const collector=createPublicCollector(onEvent,cwd);
      collector.update(call);collector.update(finish);
      if(input.requestId==='report')collector.update(answer('edited but not verified'));
      return {status:'completed',stopReason:'end_turn',...await collector.result()};
    }});
  t.after(async()=>{await svc.close();assert.ok(dirname(root)===tmpdir() && root.startsWith(join(tmpdir(),'dsh-win-acl-test-')));await rm(root,{recursive:true,force:true,maxRetries:5});});
  for(const requestId of ['empty','report']) {
    const {jobId}=await svc.send({backend:'dsh',session:'cdx-audit',permissions:'deny-all',requestId,cwd:root,prompt:'verify'});
    await svc.wait(jobId,5000);
    const {state,result}=await svc.result(jobId);
    assert.equal(state,requestId==='empty'?'failed':'completed');
    assert.equal(result.error?.code,requestId==='empty'?'WINDOWS_WORKSPACE_GRANT_DENIED':undefined);
    assert.deepEqual(result.warnings,[WINDOWS_GRANT_WARNING]);
    assert.equal(result.answer,requestId==='empty'?'':'edited but not verified');
    const details=summarizeSnapshot({job:await svc.status(jobId),result});
    assert.equal(details.commandNotStarted,true);assert.equal(details.sourceGap,false);
    // Reopen the on-disk journal through a separate reader. Both list and
    // paged APIs must preserve the diagnostic without exporting raw warnings.
    const reader=createCollaborationReader({root});
    assert.deepEqual((await reader.status(jobId)).observationDetails,details);
    for(const endpoint of ['list','events','conversation']) {
      const page=await readAPI(reader,endpoint,endpoint==='list'?{}:{jobId,afterSeq:0,limit:10});
      assert.equal(page.ok,true,endpoint);
      const item=endpoint==='list'?page.value.jobs.find(j=>j.jobId===jobId):page.value;
      assert.deepEqual(item.observationDetails,details);
      assert.doesNotMatch(JSON.stringify(page),/PRIVATE|grantWrite|SetNamedSecurityInfoW|Windows blocked sandbox setup/);
    }
    const view=observationPresentation(state,details);
    assert.equal(view.warning,true);assert.match(view.summary,/Win32 5.*未启动/);
    assert.doesNotMatch(view.summary,/任务已完成|缺失/);
    assert.doesNotMatch(await readFile(join(root,'jobs',jobId+'.jsonl'),'utf8'),/PRIVATE|grantWrite|SetNamedSecurityInfoW/);
  }
});
