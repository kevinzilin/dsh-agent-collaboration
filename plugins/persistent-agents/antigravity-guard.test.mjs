import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { delegatedAgyArgv, run, validate } from './runner.mjs';

const cwd = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const noMcp = join(cwd, 'integrations', 'acpx', 'no-mcp.json');
const argv = [join(cwd, 'fake tools', process.platform === 'win32' ? 'agy.exe' : 'agy'), 'acp'];
const input = {backend:'antigravity', cwd, session:'cdx-ag-123', action:'send', prompt:'offline fixture'};
const cfg = {loaded:{global:true,project:false},paths:{mcp:noMcp},agents:{antigravity:{argv}},authMethods:[]};
const record = {schema:'acpx.session.v1', acpxRecordId:'record', acpSessionId:'native', name:input.session, cwd, agentArgv:argv};
function guard(t, enabled = true) {
  const key = 'DSH_COLLAB_CODEX_TO_AGY';
  const previous = process.env[key];
  if (enabled) process.env[key] = '1'; else delete process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}
function fixture(config = cfg, stored = record) {
  const calls = [], sends = [];
  const execute = async args => {
    calls.push(args);
    if (args.includes('config')) return {rows:[config]};
    if (args.includes('show')) return {rows:[stored]};
    if (args.includes('status')) return {rows:[{action:'status_snapshot', acpxRecordId:'record', acpxSessionId:'native',status:'idle'}]};
    return {ok:true, rows:[]};
  };
  const capture=async a => {sends.push(a);return {ok:true};};
  const deps = {sharedSend:capture,configuredFirstTurn:async(a,existing)=>{
    if(existing)return existing({...record,cwd:a.cwd,name:a.session,agentArgv:a.argv});
    const {configuredFirstTurn}=await import('./first-turn-lifecycle.mjs');
    let current={...stored,lastSeq:0};
    const acquire=async()=>async()=>{};
    return configuredFirstTurn(a,undefined,{normalizeArgv:()=>({agentCommand:'agy'}),canonical:v=>v,
      findExact:async()=>current,api:{acquire,guardAbsentOwner:acquire,readRecord:async()=>current,
        writeRecord:async row=>{current=row;},
        readConfigState:async r=>r.acpxRecordId==='record'?null:{state:'confirmed',boundRecordId:'record',boundNativeSessionId:'native'},
        readTail:async()=>({requestId:null,sequence:0,activeSize:0})}});
  }};
  return {calls, sends, invoke: (patch, overrides) => run({...input,...patch},execute,{...deps,...overrides})};
}

test('delegated process admits only its own Antigravity namespace, operations and approvals', t => {
  guard(t);
  for (const patch of [{backend:'codex'}, {session:'default'}, {session:'cdx-ag-'}, {session:[input.session]}, {cwd:'relative'},
    {action:'configure',permissions:'approve-all'}, {action:'history'}, {action:'trace'}, {action:'ensure',permissions:'approve-all'}]) {
    assert.throws(() => validate({...input,...patch}),{code:'INVALID_INPUT'});
  }
  validate({...input,action:'send',permissions:'approve-all'});
});

test('ordinary runner cannot take over reserved sessions; unrelated sessions are unchanged', async t => {
  guard(t,false);
  for (const action of ['send','status','close','ensure','configure']) assert.throws(() => validate({...input,action}),{code:'INVALID_INPUT'});
  await assert.rejects(delegatedAgyArgv(cwd),{code:'INVALID_INPUT'});
  const f = fixture();
  await f.invoke({action:'status',session:'default',permissions:'approve-all'});
  assert.deepEqual(f.calls.map(args => args.at(-2)),['-s','show']);
  assert.ok(f.calls.every(args => !args.includes('--mcp-config') && args.includes('--approve-all')));
  validate({...input,backend:'codex'});
});

test('protected DSH and Antigravity launches reject project overrides before ensure, first-turn and configuration',async t=>{
  guard(t,false);
  const argvCodex = [process.execPath,join(cwd,'integrations','acpx','codex-launch.mjs')];
  for(const backend of ['codex','antigravity']) {
    const selected = backend === 'codex' ? argvCodex : argv;
    const global = {...cfg,agents:{[backend]:{argv:selected}}};
    for(const patch of [{action:'ensure'},{action:'send',permissions:'approve-all'},{action:'configure',model:'m'},{executionConfig:{model:'m'}}]) {
      const f=fixture({...global,loaded:{global:true,project:true}});
      await assert.rejects(f.invoke({...patch,session:'default',backend},{protectedLaunch:true}),{code:'CONFIGURATION_MISMATCH'});
      assert.equal(f.calls.length,1);
      assert.deepEqual(f.calls[0].slice(-2),['config','show']);
    }
    const f=fixture(global,{...record,agentArgv:selected,name:'default'});
    await f.invoke({session:'default',backend},{protectedLaunch:true});
    assert.equal(f.sends.length,1);
    assert.ok(f.calls.every(args=>args.includes(noMcp)));
    assert.deepEqual(f.sends[0].argv,selected);
  }
});

test('global argv preflight and explicit empty ACPX MCP list apply before ensure and resume', async t => {
  guard(t);
  assert.deepEqual(JSON.parse(await readFile(noMcp,'utf8')),{mcpServers:[]});
  for (const patch of [{action:'ensure'},{action:'send'},{action:'send',autoEnsure:false,permissions:'deny-all'},{action:'status'},{action:'close'}]) {
    const f = fixture();
    await f.invoke(patch);
    assert.deepEqual(f.calls[0].slice(-2),['config','show']);
    for (const args of f.calls) assert.equal(args[args.indexOf('--mcp-config')+1],noMcp);
    assert.equal(f.calls.some(args => args.includes('ensure')),false);
    assert.equal(f.sends.length,Number(patch.action==='send'));
    if (f.sends.length) assert.deepEqual(f.sends[0].argv,argv);
  }
});

test('project overrides, unsafe argv and custom auth fail before any agent launch', async t => {
  guard(t);
  await assert.rejects(delegatedAgyArgv('relative'),{code:'INVALID_INPUT'});
  for (const patch of [
    {loaded:{global:true,project:true}},{loaded:{global:false,project:false}},{loaded:undefined},
    {paths:{}},{authMethods:['custom']},{permissionPolicy:{}},
    ...[['agy','acp'],[join(cwd,'wrapper.exe'),'acp'],[argv[0],'--print'],[...argv,'--dangerously-skip-permissions']]
      .map(argv => ({agents:{antigravity:{argv}}})),
  ]) {
    for (const request of [{},{action:'configure',model:'wanted'},{executionConfig:{model:'wanted'}}]) {
      const f = fixture({...cfg,...patch});
      const forbidden = () => assert.fail('blocked launcher must not reach native control');
      await assert.rejects(f.invoke(request,{strictConfigure:forbidden,configuredFirstTurn:forbidden}),{code:'CONFIGURATION_MISMATCH'});
      assert.equal(f.calls.length,1);
      assert.equal(f.sends.length,0);
    }
  }
});

test('record identity and launch argv must match before use or close', async t => {
  guard(t);
  for (const action of ['ensure','status','send']) {
    const f = fixture(cfg,{...record,acpSessionId:'different'});
    await assert.rejects(f.invoke({action}),{code:'SESSION_MISMATCH'});
    assert.equal(f.sends.length,0);
  }
  for (const patch of [{agentArgv:undefined},{agentArgv:[...argv,'--dangerously-skip-permissions']},{name:'other'},{cwd:join(cwd,'other')}]) {
    for (const action of ['send','close','ensure','status','configure']) {
      const f = fixture(cfg,{...record,...patch});
      await assert.rejects(f.invoke({action,autoEnsure:false}),{code:'SESSION_MISMATCH'});
      assert.equal(f.sends.length,0);
      assert.equal(f.calls.some(args => args.includes('close')),false);
    }
  }
});

test('guarded configure and configured first turn use only preflighted argv, no ensure or second config source', async t => {
  guard(t);
  const f = fixture();
  const configured=await f.invoke({action:'configure',model:'wanted',reasoning_effort:'high'}, {
    strictConfigure: async a => {
      assert.deepEqual(a.argv,argv);
      assert.ok(!f.calls.some(args=>args.includes('status')));
      assert.equal(await a.checkIdle(),'idle');
      return {...record,acpx:{current_model_id:a.model,config_options:[{id:'model',currentValue:a.model},{id:'thought_level',currentValue:a.reasoning_effort}]}};
    },
  });
  assert.equal(configured.session.model,'wanted');
  assert.equal(configured.session.configOptions[1].currentValue,'high');
  const selection={model:'wanted',reasoningEffort:'high'};
  const sent=await f.invoke({executionConfig:selection,autoEnsure:false},{
    configuredFirstTurn: async a => {
      assert.deepEqual(a.argv,argv);
      assert.equal(a.autoEnsure,false);
      assert.deepEqual(a.executionConfig,selection);
      return {ok:true};
    },
  });
  assert.equal(sent.ok,true);
  assert.equal(f.calls.filter(args=>args.includes('config')).length,2);
  assert.ok(f.calls.every(args=>args.includes(noMcp) && !args.includes('ensure')));
});

for (const delegated of [false,true]) test(`${delegated?'Codex':'DSH'} to AGY: configure existing stream, bind exact selection and reject saved drift`, async t => {
  guard(t,delegated);
  const session=delegated?input.session:'ordinary';
  const found={...record,name:session,acpx:{current_model_id:'previous'}};
  const selected={...found,acpx:{current_model_id:'wanted',session_options:{model:'wanted'},
    desired_config_options:{thought_level:'high'},config_options:[
      {id:'model',category:'model',currentValue:'wanted'},
      {id:'thought_level',category:'thought_level',currentValue:'high'},
    ]}};
  for (const scenario of ['ok','wrong-effort','effort-id','wrong-desired','stale-desired','duplicate','model-drift','identity-drift']) {
    const next=structuredClone(selected);
    if (scenario==='wrong-effort') next.acpx.config_options[1].currentValue='low';
    if (scenario==='effort-id') next.acpx.config_options[1].id='reasoning_effort';
    if (scenario==='wrong-desired') next.acpx.desired_config_options.thought_level='low';
    if (scenario==='stale-desired') next.acpx.desired_config_options.reasoning_effort='high';
    if (scenario==='duplicate') next.acpx.config_options.push({...next.acpx.config_options[1]});
    if (scenario==='model-drift') next.acpx.current_model_id='other';
    if (scenario==='identity-drift') next.acpSessionId='different';
    let shows=0, sends=0;
    const execute=async args=>{
      assert.equal(args.includes(noMcp),delegated);
      assert.ok(!args.includes('ensure'));
      if (args.includes('config')) return {rows:[cfg]};
      if (args.includes('status')) return {rows:[{action:'status_snapshot',status:'idle',acpxRecordId:'record',acpxSessionId:'native'}]};
      assert.ok(args.includes('show'));
      return {rows:[shows++===0 ? found : next]};
    };
    const request=run({...input,session,stream:true,executionConfig:{model:'wanted',reasoningEffort:'high'}},execute,{
      configuredFirstTurn:async(a,existing)=>existing(found),
      strictConfigure:async a=>{
        assert.equal(await a.checkIdle(),'idle');
        assert.equal(a.reasoning_effort,'high');assert.equal(a.model,'wanted');
        return selected;
      },
      sharedSend:async(a,opts)=>{
        sends++;
        assert.equal(a.stream,true);
        assert.deepEqual(opts.expectedSelection,{recordId:'record',nativeSessionId:'native',agentSessionId:undefined,model:'wanted',reasoningEffort:'high'});
        return {ok:true};
      },
    });
    if (scenario==='ok') assert.equal((await request).ok,true);
    else await assert.rejects(request,e=>['CONFIGURATION_MISMATCH','SESSION_MISMATCH'].includes(e.code));
    assert.equal(sends,Number(scenario==='ok'));
  }
});

test('AGY status probe runs inside strict configure and only offers matching SIGTERM retirement for verification', async t => {
  guard(t);
  const lastPromptAt='2026-01-01T01:00:00Z';
  const retired={...record,lastAgentExitSignal:'SIGTERM',lastAgentDisconnectReason:'process_exit',lastRequestId:'req',lastPromptAt,lastAgentExitAt:'2026-01-01T01:01:00Z'};
  for (const patch of [{},{status:'alive'},{status:'unknown'},{pid:1000},{signal:'SIGINT'},{lastPromptTime:'other'},{exitCode:1}]) {
    let inGuard=false;
    const execute=async args=>{
      if (args.includes('config')) return {rows:[cfg]};
      if (args.includes('show')) return {rows:[retired]};
      assert.equal(inGuard,true);
      assert.ok(args.includes('status'));
      return {rows:[{action:'status_snapshot',acpxRecordId:'record',acpxSessionId:'native',status:'dead',signal:'SIGTERM',lastPromptTime:lastPromptAt,...patch}]};
    };
    const result=run({...input,action:'configure',reasoning_effort:'high'},execute,{
      strictConfigure:async a=>{inGuard=true;assert.equal(await a.checkIdle(),'retired');return retired;},
    });
    if (!Object.keys(patch).length) assert.equal((await result).ok,true);
    else await assert.rejects(result,e=>['SESSION_OWNER_ACTIVE','SESSION_STATUS_UNKNOWN'].includes(e.code));
  }
});
