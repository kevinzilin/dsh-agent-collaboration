// Explicit opt-in. Use the installed Cordis registry, presets and confined
// filesystem in memory. No desktop, saved sessions, model provider or shell.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverInstalledRuntime } from '../../integrations/dsh-acp/runtime-discovery.mjs';
import { createNativeControl } from './runtime.mjs';

if (!process.versions.electron) {
  const { executable, cliPath, version } = await discoverInstalledRuntime({ probeAsar:true });
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-tool-check-')));
  try {
    const temp = join(home, 'temp');
    await mkdir(temp);
    console.log('Installed DSH', version);
    execFileSync(executable, [fileURLToPath(import.meta.url), cliPath], {
      stdio:'inherit', windowsHide:true, timeout:30000, cwd:home,
      env:{ ELECTRON_RUN_AS_NODE:'1', SystemRoot:process.env.SystemRoot, TEMP:temp, TMP:temp,
        USERPROFILE:home, HOME:home, DSH_HOME:home, DSH_AGENTS_HOME:home, APPDATA:home, LOCALAPPDATA:home, DSH_TELEMETRY_DISABLED:'1' }
    });
  } finally { await rm(home, {recursive:true,force:true}); }
} else {
  const installed = createRequire(process.argv[2]);
  const load = name => installed('@deepseek-ai/' + name);
  const root = new (load('cordis').Context)(), fibers = [];
  const cwd = join(process.cwd(), 'workspace');
  await mkdir(cwd);
  await writeFile(join(cwd,'source.txt'), 'marker');
  let handle, control;
  try {
    const mount = async (plugin, config) => {
      const fiber = await root.plugin(plugin.default ?? plugin, config);
      fibers.push(fiber);
      assert.equal(fiber.state, 2, plugin.name);
    };
    await mount({name:'isolated',apply(ctx) {
      ctx.provide('systemPrompt', { variable(){}, context(){}, section(){}, tools(){}, getContextOrder(){return 1;}, getSectionOrder(){return 1;} });
      ctx.provide('llm', { async resolveCallConfig(){return {};}, prepareCall(){throw Error('Generation prohibited');} });
      ctx.provide('shell', { sandboxMode:'read-only' });
    }});
    for (const name of ['session-store','session-data-persisted','session-projection','agent','tools','user-approval',
      'sandbox-policy','fs-sandbox','working-directory','permission-presets','tool-registry-native','tool-fs','agent-loop']) {
      const config = {
        'user-approval':{policy:'ask'}, 'sandbox-policy':{mode:'read-only',workspaceRoot:cwd},
        'permission-presets':{presets:Object.fromEntries(['read-only','workspace-write'].map(mode=>[mode,{sandbox:mode,approval:'ask',name:mode}]))},
        'agent-loop':{agents:[],maxParallelToolCalls:1}
      }[name];
      await mount(load('dsh-'+name),config);
    }
    const params = { sessionId:'test-agent', cwd };
    handle = await root.agents.create({sessionId:params.sessionId,meta:{cwd},agentOptions:{provider:'fixture',model:'test'}});
    const { agent } = handle;
    const ctx = { profileContext:{name:'acp'}, agents:root.agents, permissionPresets:root.permissionPresets,
      sandboxPolicy:root.sandboxPolicy, approval:root.approval, sessions:root.sessions,
      jobs:{list:()=>[]}, subagents:{listDescendants:async()=>[]} };
    control = createNativeControl({ctx,permissionModes:['read-only','workspace-write'],toolGuard:'codex'});
    assert.equal((await control.dispatch('bind',params)).toolGuard,'codex');
    let count=0;
    const call = async (name, args, ok) => {
      const batch = await root.tools.execute({agent, calls:[{type:'tool-call',id:'call-'+(++count),name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});
      const result = batch.results[0].result;
      const text = result.content.map(item=>item.text).join('');
      assert.equal(result.isError,!ok, name+' '+text);
      return text;
    };
    const write = async (file, mode, denial) => {
      const path = join(cwd,file);
      const result = await call('write',{file_path:path,content:'marker',...(mode && {sandbox_permissions:mode,justification:'test'})},!denial);
      if(!denial) assert.equal(await readFile(path,'utf8'),'marker');
      else {
        assert.match(result,denial);
        await assert.rejects(readFile(path),{code:'ENOENT'});
      }
    };
    for(const permissionMode of ['read-only','workspace-write','read-only']){
      const receipt = await control.dispatch('configure',{...params,permissionMode});
      assert.equal(receipt.sessionId,agent.id);
      assert.equal(receipt.sandboxMode,permissionMode);
      assert.match(await call('read',{file_path:join(cwd,'source.txt')},true),/marker/);
      if(permissionMode==='workspace-write'){
        await write('plain.txt');
        await write('proof.txt',permissionMode);
        await write('../outside.txt',permissionMode,/access denied under workspace-write/);
        await write('full.txt','danger-full-access',/cannot escalate/);
      } else {
        await write('readonly.txt',undefined,/access denied under read-only/);
        await write('denied.txt','workspace-write',/cannot escalate/);
      }
      console.log(agent.id,permissionMode,'passed');
    }
    assert.match(await call('read',{file_path:join(cwd,'proof.txt')},true),/marker/);
  } finally {
    control?.dispose();
    await handle?.dispose();
    for (const fiber of fibers.reverse()) await fiber.dispose();
  }
}
