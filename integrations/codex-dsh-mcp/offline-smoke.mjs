// Opt-in: real ACPX + worker + mock ACP executable, never a user account or model.
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { runAntigravity } from './antigravity.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { resolveAcpxPaths } from '../acpx/runtime-paths.mjs';
import { runCollaboration } from '../../plugins/persistent-agents/collaboration-worker.mjs';
import { handleRequest } from '../../plugins/persistent-agents/runner.mjs';
import { startMcpServer } from '../antigravity-codex-mcp/server.mjs';
import { startCodexDshMcp } from './server.mjs';
import { operatorProjectAccess, projectAccess as readAccess } from '../collaboration-mcp-core/project-grants.mjs';

if (!process.argv[2]) {
  const tmp = await realpath(tmpdir()), root = await mkdtemp(join(tmp,'agy-mock-'));
  try {
    const cwd = join(root,'project'), exe=join(root,process.platform==='win32'?'agy.exe':'agy');
    await mkdir(cwd); await mkdir(join(root,'.acpx')); await mkdir(join(root,'Temp'));
    await copyFile(process.execPath,exe);
    await copyFile(new URL('./offline-acp-fixture.cjs',import.meta.url),join(cwd,'acp'));
    const adapter = join(root,'mock-adapter');
    await mkdir(join(adapter,'dist'),{recursive:true});
    await writeFile(join(adapter,'package.json'), JSON.stringify({name:'@agentclientprotocol/codex-acp', version:'2.13.0'}));
    await copyFile(new URL('./offline-acp-fixture.cjs',import.meta.url),join(adapter,'dist','index.js'));
    const launcher = fileURLToPath(new URL('../acpx/codex-launch.mjs',import.meta.url));
    await writeFile(join(root,'.acpx','config.json'),JSON.stringify({agents:{antigravity:{argv:[exe,'acp']},codex:{argv:[process.execPath,launcher]}}}));
    const env={MOCK_CODEX:'1', DSH_CODEX_ACP_PACKAGE_DIR:adapter, CODEX_PATH:process.execPath, HOME:root,USERPROFILE:root,SUB_API_KEY:'fixture-only',APPDATA:root,LOCALAPPDATA:root};
    for(const k of ['PATH','TMP','TEMP','SystemRoot','WINDIR','COMSPEC','PATHEXT']) if(process.env[k])env[k]=process.env[k];
    const child=spawn(process.execPath,[fileURLToPath(import.meta.url),root],{cwd,env,stdio:'inherit',windowsHide:true});
    const [code]=await once(child,'exit'); assert.equal(code,0);
  } finally {
    assert.ok(dirname(root)===tmp && root.startsWith(join(tmp,'agy-mock-')));
    await rm(root,{recursive:true,force:true,maxRetries:12});
  }
} else {
  const root=process.argv[2],cwd=process.cwd();
  assert.equal(homedir(),root); assert.equal(cwd,join(root,'project'));
  const input=new PassThrough(), output=new PassThrough();
  assert.equal(process.env.DSH_CODEX_ACP_PACKAGE_DIR,join(root,'mock-adapter'));
  assert.equal(process.env.CODEX_PATH,process.execPath);
  // The worker checks the OS account's grant ledger independently of HOME.
  // Give only this isolated worker a fixture account, never a real grant.
  class FixtureWorker extends Worker {
    constructor(url,options){
      super(new URL('data:text/javascript,'+encodeURIComponent(`
        import os from 'node:os';
        import {syncBuiltinESMExports} from 'node:module';
        if(os.homedir()!==${JSON.stringify(root)})throw Error('Not an isolated worker');
        os.userInfo=()=>({homedir:os.homedir()});
        syncBuiltinESMExports();
        await import(${JSON.stringify(url.href)});
      `)),options);
    }
  }
  const agy=(request,options)=>runAntigravity(request,options,FixtureWorker);
  let server=startCodexDshMcp({input,output,standalone:true,agy,projectAccess:route=>readAccess(route,ledger),nativeFactory:()=>assert.fail('unexpected DSH')});
  let id=0;
  async function call(name,args){
    const response=once(output,'data');
    input.write(JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:++id,params:{name,arguments:args}})+'\n');
    const {result}=JSON.parse((await response)[0]);
    if(result.isError)throw Error(result.content[0].text);
    return result.structuredContent;
  }
  const ledger = {root:join(root,'.acpx','project-access'),standalone:true};
  const projectAccess = route => readAccess(route,ledger);
  async function lifecycle(sourceBackend,backend) {
    const session='matrix-'+sourceBackend+'-'+backend;
    const id={cwd,session};
    const grant={sourceBackend,backend,cwd,scope:'develop'};
    const dsh=sourceBackend==='dsh';
    const grants=dsh?{root:join(root,'dsh-grants')}:ledger;
    const tool='delegate_to_'+backend;
    const saved=async()=>JSON.parse(await readFile('saved.json','utf8'));
    const dispatch=async (step,access='read')=>{
      const requestId=session+'-'+step;
      if(dsh){
        try{
          const result=await runCollaboration({...id,action:'send',backend,prompt:step,requestId,
            permissions:access==='develop'?'approve-writes':'approve-reads'}, {projectAccess:route=>readAccess(route,grants)});
          return {state:result.jobState,answer:result.text};
        }catch(error){
          if(!error.details?.jobState)throw error;
          return {state:error.details.jobState,code:error.code};
        }
      }
      const {jobId}=await call(tool,{...id,requestId,prompt:step,access});
      await call('collab_wait',{jobId,timeoutMs:30000});
      const {state,result}=await call('collab_result',{jobId});
      return {state,answer:result.answer,code:result.error?.code};
    };
    const storage=await import(new URL('./ipc-CyhxsuDZ.js',resolveAcpxPaths().runtimeUrl));
    const checkpoint=async recordId=>{
      const record=await storage.R(recordId);
      const files=await readdir(storage.gt());
      return {record,locked:files.some(file=>join(storage.gt(),file)===storage.vt(recordId))};
    };
    const findRecord=async native=>{
      for(const name of await readdir(storage.gt())){
        if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;
        const r=await storage.R(name.slice(0,-5));
        if(r.acpSessionId===native)return r.acpxRecordId;
      }
      assert.fail('missing native record');
    };
    await operatorProjectAccess('grant',{...grant,ttlMinutes:5},async()=>true,grants);
    await writeFile('probe-approvals','');
    if(dsh && backend==='antigravity'){
      delete process.env.MOCK_CODEX;
      delete process.env.SUB_API_KEY;
      process.env.MOCK_DSH='1';
    }
    try{
      let native,recordId,prefix=[];
      for(const [step,access,n] of [['start','read',1],['startup','read',1],['edit','develop',2],['review','read',3],['disconnect','read',4]]){
        const fault=['startup','disconnect'].includes(step);
        if(fault)await writeFile(step,'');
        let outcome;
        try{outcome=await dispatch(step,access);}finally{if(fault)await rm(step);}
        const current=await saved();
        native??=current.sessionId;
        recordId??=await findRecord(native);
        const {record,locked}=await checkpoint(recordId);
        console.log(session,step,native,current.count,outcome.state,outcome.code??outcome.answer,'pid',record.pid,'locked',locked);
        assert.equal(current.sessionId,native);
        assert.equal(record.acpSessionId,native);
        assert.equal(current.count,n);
        assert.deepEqual(record.messages.slice(0,prefix.length),prefix);
        if(step==='disconnect'){
          assert.equal(outcome.state,'unknown');
          assert.ok(locked);
          break;
        }
        assert.equal(record.pid??null,null);
        assert.equal(locked,false);
        if(step==='startup'){
          assert.equal(outcome.state,'failed');
          assert.equal(outcome.code,'AGENT_STARTUP_FAILED');
          assert.deepEqual(record.messages,prefix);
          continue;
        }
        assert.equal(outcome.state,'completed');
        assert.equal(record.lastRequestId,session+'-'+step);
        const mode=backend==='codex'?' mode='+(access==='develop'?'workspace-write':'read-only'):'';
        assert.equal(outcome.answer,'neon/high #'+n+mode+' edit='+(access==='develop'?'yes':'no')+' execute=no');
        assert.ok(record.messages.length>prefix.length);
        prefix=record.messages;
      }
      await assert.rejects(dispatch('blocked'),/CHANNEL_BUSY|Channel|unresolved/i);
      if(dsh){
        for(const action of ['ensure','configure','close']){
          const frames=[];
          await handleRequest(JSON.stringify({...id,backend,action,...(action==='configure'&&{model:'carbon'})}),{write:v=>frames.push(v)});
          assert.equal(frames[0].code,'CHANNEL_BUSY');
        }
      }else if(backend==='codex'){
        await assert.rejects(call('codex_close',id),/CHANNEL_BUSY|Channel|unresolved/i);
      }else for(const action of ['configure','close']){
        await assert.rejects(control({...id,action,...(action==='configure'&&{model:'carbon'})}),/CHANNEL_BUSY|Channel|unresolved/i);
      }
      assert.equal((await saved()).count,4);
    }finally{
      await rm('probe-approvals');
      await operatorProjectAccess('revoke',grant,async()=>true,grants);
    }
  }
  const control=args=>call('antigravity_session',{cwd,...args});
  async function send(requestId,choice={},tool='delegate_to_antigravity',expectedFailure){
    await writeFile('hold-prompt', '');
    const {jobId}=await call(tool,{cwd,prompt:'offline fixture',requestId,...choice});
    try {
      const deadline = Date.now()+30000;
      let job;
      do {
        await new Promise(resolve=>setTimeout(resolve,80));
        job=await call('collab_status',{jobId});
      } while (!job.turnModels?.reported && ['accepted','running'].includes(job.state) && Date.now()<deadline);
      assert.equal(job.state,'running',JSON.stringify(job));
      assert.deepEqual(job.turnModels.reported,{model:choice.model??'neon',reasoningEffort:choice.reasoning_effort??'high'});
    } finally { await rm('hold-prompt'); }
    await call('collab_wait',{jobId,timeoutMs:30000});
    const value=await call('collab_result',{jobId});
    if(expectedFailure){
      assert.equal(value.state,'failed',JSON.stringify(value));
      assert.equal(value.result.error.code,expectedFailure);
      assert.equal(value.result.answer,'');
      for(const name of ['collab_status','collab_app_events']){
        const record=await call(name,{jobId});
        assert.equal(record.observationDetails.failureCode,expectedFailure);
        assert.equal(record.observationDetails.failureCauseCode,'WINDOWS_PROCESS_DENIED');
        assert.equal(record.observationDetails.failurePhase,undefined);
      }
      return;
    }
    if(value.state!=='completed'){
      const storage=await import(new URL('./ipc-CyhxsuDZ.js',resolveAcpxPaths().runtimeUrl));
      for(const file of await readdir(storage.gt())){
        if(!/^[a-f0-9-]{36}\.json$/.test(file))continue;
        const r=await storage.R(file.slice(0,-5));
        if(r.lastRequestId===requestId)console.log('unsettled',requestId,r.pid,r.lastAgentExitCode,r.lastAgentExitSignal,r.lastAgentDisconnectReason,r.lastSeq,await new storage.J(r).readTail());
      }
    }
    assert.equal(value.state,'completed',JSON.stringify(value));return value.result.answer;
  }
  try {
    assert.equal((await control({action:'catalog',model:'carbon'})).model,'carbon');
    assert.equal(await send('first',{model:'carbon',reasoning_effort:'low'}),'carbon/low #1');
    assert.equal((await control({action:'status'})).reasoning_effort,'low');
    const changed=await control({action:'configure',model:'neon',reasoning_effort:'high'});
    assert.equal(changed.model,'neon');assert.equal(changed.reasoning_effort,'high');
    assert.equal(await send('second'),'neon/high #2');
    assert.equal((await control({action:'history'})).jobs.length,2);
    const saved=async()=>JSON.parse(await readFile('saved.json','utf8'));
    const before=await saved();
    await writeFile('ignore-replay','');
    try {
      const {jobId}=await call('delegate_to_antigravity',{cwd,prompt:'must not run',requestId:'drift'});
      await call('collab_wait',{jobId,timeoutMs:30000});
      const failed=await call('collab_result',{jobId});
      assert.equal((await saved()).count,before.count,'unconfirmed replay dispatched a prompt');
      assert.equal(failed.result.error?.code,'CONFIGURATION_MISMATCH',JSON.stringify(failed));
    } finally { await rm('ignore-replay'); }
    assert.equal(await send('after-drift'),'neon/high #3');
    assert.equal((await saved()).sessionId,before.sessionId);
    await lifecycle('codex','antigravity');
    await server.close();

    const grant = {cwd,sourceBackend:'antigravity',backend:'codex',scope:'develop'};
    server=startMcpServer({input,output,standalone:true,projectAccess,nativeServiceFactory:()=>assert.fail('unexpected DSH')});
    const access = () => call('collab_access',{cwd,backend:'codex'});
    assert.equal((await access()).develop,false);
    await operatorProjectAccess('grant',{...grant,ttlMinutes:5},async()=>true,ledger);
    assert.equal((await access()).develop,true);
    const first = await send('c1',{access:'develop'},'delegate_to_codex');
    assert.match(first, /#1 mode=workspace-write edit=yes execute=no$/);
    const second = await send('c2',{access:'read'},'codex_send');
    assert.match(second, /#2 mode=read-only edit=no execute=no$/);
    const resumed = await send('c2-dev',{access:'develop'},'delegate_to_codex');
    assert.match(resumed, /#3 mode=workspace-write edit=yes execute=no$/);
    const configured = await send('c3',{session:'configured',access:'develop',model:'carbon',reasoning_effort:'high'},'delegate_to_codex');
    assert.equal(configured,'carbon/high #1 mode=workspace-write edit=yes execute=no');
    const effortOnly = await send('c4',{session:'effort',access:'review',reasoning_effort:'low'},'codex_send');
    assert.equal(effortOnly,'neon/low #1 mode=read-only edit=no execute=no');
    const interrupted={session:'interrupted',access:'develop',model:'carbon',reasoning_effort:'high'};
    await writeFile('stop-on-denial','');
    try {
      await send('stop',interrupted,'delegate_to_codex','TURN_CANCELLED_AFTER_DENIAL');
    } finally { await rm('stop-on-denial'); }
    const follow=await send('resume-read',{...interrupted,access:'review'},'delegate_to_codex');
    assert.equal(follow,'carbon/high #2 mode=read-only edit=no execute=no');
    const edit=await send('resume-edit',interrupted,'delegate_to_codex');
    assert.equal(edit,'carbon/high #3 mode=workspace-write edit=yes execute=no');
    await operatorProjectAccess('revoke',grant,async()=>true,ledger);
    assert.equal((await access()).develop,false);
    await assert.rejects(call('delegate_to_codex',{cwd,prompt:'must not run',access:'develop',requestId:'revoked'}),/PROJECT_ACCESS_DENIED|Project access missing/);
    await lifecycle('antigravity','codex');
    await lifecycle('dsh','codex');
    await lifecycle('dsh','antigravity');
    console.log('Standalone Antigravity → ACPX → mock Codex: default, model + effort, effort only, same-session mode and approval changes.');
    console.log('Offline MCP → ACPX → mock AGY: first selection, idle switch, unconfirmed replay stopped, original context resumed.');
  } finally {await server.close()}
}
