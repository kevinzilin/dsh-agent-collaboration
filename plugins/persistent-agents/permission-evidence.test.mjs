import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { boundOperation, sendResult } from '../../integrations/codex-dsh-mcp/antigravity-worker.mjs';
import { ownedPromptWindow, permissionFailure } from './permission-evidence.mjs';

const recordId = 'test-record', sessionId = 'native-session';
const rpc = body => ({jsonrpc:'2.0',...body});
// Redacted incident shape: permission RPC string '1', reject_once, public
// execute failure, no assistant message, prompt RPC number 4 ends normally.
const prompt = rpc({id:4,method:'session/prompt',params:{sessionId,prompt:[{type:'text',text:'PRIVATE'}]}});
const permission = rpc({id:'1',method:'session/request_permission',params:{sessionId,
  toolCall:{toolCallId:'operation',kind:'execute',status:'pending',title:'PRIVATE',rawInput:'PRIVATE'},
  options:[{optionId:'ok',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}]}});
const decision = (outcome='selected',optionId='deny') => rpc({id:'1',result:{outcome:{outcome,...(outcome==='selected'?{optionId}:{})}}});
const done = rpc({id:4,result:{stopReason:'end_turn'}});

async function temporary(t) {
  const home = await mkdtemp(path.join(os.tmpdir(),'acpx-evidence-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  return home;
}

test('owned permission evidence needs direction, exact RPC type and corroborating counts',()=>{
  const total={requested:1,approved:0,denied:1,cancelled:0};
  for(const scenario of ['ok','inbound-spoof','duplicate-id','numeric-reply','unconfirmed','late']){
    const window=ownedPromptWindow(sessionId);
    window.observe(prompt,'outbound');window.written();
    window.observe(permission,'inbound');
    if(scenario==='duplicate-id')window.observe(permission,'inbound');
    if(scenario==='late')window.observe(done,'inbound');
    window.observe(scenario==='numeric-reply'?{...decision(),id:1}:decision(),scenario==='inbound-spoof'?'inbound':'outbound');
    window.observe(done,'inbound');
    const counts=scenario==='unconfirmed'?{...total,denied:0,approved:1}:total;
    assert.equal(permissionFailure(window.scopedStats(counts)),scenario==='ok'?'PERMISSION_DENIED':undefined,scenario);
  }
});

test('native stats require consistent nonnegative integer per-turn counters',()=>{
  const stats={requested:1,approved:0,denied:1,cancelled:0};
  assert.equal(permissionFailure(stats),'PERMISSION_DENIED');
  for(const invalid of [null,{denied:1},{...stats,denied:'1'},{...stats,denied:-1},{...stats,requested:0},
    {...stats,denied:0.5,cancelled:0.5},{...stats,approved:1,denied:0}]) assert.equal(permissionFailure(invalid),undefined);
});

test('Codex→Antigravity binds the settled empty turn and forwards only known failure labels',async t=>{
  const root=await temporary(t);
  const input={action:'send',backend:'antigravity',session:'demo',cwd:root};
  let name;
  const run=async a=>{
    if(a.action==='status')return {session:{recordId,nativeSessionId:sessionId,cwd:root,name}};
    assert.equal(a.autoEnsure,!name);name??=a.session;assert.equal(a.session,name);
    return {ok:true,stopReason:'end_turn',text:'',recordId,nativeSessionId:sessionId,taskFailure:'PERMISSION_DENIED',trace:['PRIVATE']};
  };
  for(let n=0;n<2;n++) {
    const publicResult=sendResult(await boundOperation(input,root,run));
    assert.equal(publicResult.taskFailure,'PERMISSION_DENIED');
    assert.doesNotMatch(JSON.stringify(publicResult),/PRIVATE|recordId|nativeSessionId/);
  }
  const turn = {ok:true,stopReason:'end_turn',text:''};
  for(const taskFailure of ['PERMISSION_CANCELLED','TOOL_FAILED_NO_ANSWER','EMPTY_RESPONSE'])assert.equal(sendResult({...turn,taskFailure}).taskFailure,taskFailure);
  for(const taskFailure of [undefined,'PRIVATE',{secret:'PRIVATE'}])assert.equal('taskFailure' in sendResult({...turn,taskFailure}),false);
  assert.equal('taskFailure' in sendResult({...turn,text:'answer',taskFailure:'PERMISSION_DENIED'}),false);
});
