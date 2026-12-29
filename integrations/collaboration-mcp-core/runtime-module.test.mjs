import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, unlink, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { release } from './runtime-module-fixture.mjs';
import { bindRuntimeModule, moduleFailure } from './runtime-module.mjs';
import { createCollaborationReader, createCollaborationService } from '../collab-core/index.mjs';
import { configureCodex } from '../antigravity-codex-mcp/codex-async.mjs';
import { dispatchAntigravity } from '../codex-dsh-mcp/antigravity.mjs';
import { withActivationAdmission } from '../../plugins/persistent-agents/activation-control.mjs';
import { createRunnerExecutor } from '../antigravity-codex-mcp/collaboration.mjs';

const input = cwd => ({ backend:'codex', cwd, action:'send', session:'fixture', requestId:'test', prompt:'offline' });
const fakeCli = async args => {
  assert.ok(args.includes('config'));
  return { rows:[{agents:{codex:{argv:['fake']}}}] };
};
const withSessionLock = (_, work) => work();
const historyControls = (run, root) => ({ lock:withSessionLock, execute:a => run(a, async argv => {
  assert.ok(argv.includes('--approve-reads'));
  return {rows:[{schema:'acpx.session.v1', name:'agy-fixture', cwd:root, acpxRecordId:'record', acpSessionId:'native',
    messages:[{Agent:{content:[{Text:'answer'}]}}]}]};
}) });
const fixtureLifecycle = `
  export { antigravitySelection, strictConfigure, selectionFor, confirmCodexPersistence } from './shared-send.mjs';
  export function prepareTurnRuntime() { return {text:'prepared'}; }
  export function configuredFirstTurn(a, existing, runtime) {
    return {ok:true, text:runtime?.text ?? 'original', mode:a.executionConfig?.reasoningEffort,
      recordId:'fixture', nativeSessionId:'native'};
  }
  export function configureBoundSession() {}
  export function resumeBoundTurn() {}
`;

test('the first configured and default requests use the code loaded at startup even after a disk update', async t => {
  const { root, load, setLifecycle } = await release(t);
  await setLifecycle(fixtureLifecycle);
  const { run } = await load('runner.mjs');
  await setLifecycle("import { missing } from './shared-send.mjs';");
  const execute = createRunnerExecutor({ run: a => run(a,fakeCli), withSessionLock });
  for (const executionConfig of [{ model:'fixture', reasoningEffort:'high' }, { reasoningEffort:'high' }, undefined]) {
    const result = await execute({...input(root), executionConfig}, {signal:new AbortController().signal});
    assert.equal(result.text,'original');
    assert.equal(result.mode,executionConfig?.reasoningEffort);
  }
});

test('a broken shared-send dependency preserves MCP controls and history and survives DSH storage and replay', async t => {
  const { root, load } = await release(t);
  await writeFile(join(root,'plugins/persistent-agents/permission-evidence.mjs'),
    'export function ownedPromptWindow() {}');
  const { inspect } = await load('../../integrations/antigravity-codex-mcp/server.mjs');
  const { run } = await load('runner.mjs');
  const { runCollaboration } = await load('collaboration-worker.mjs');
  const controls = historyControls(run, root);
  const scope = {cwd:root,session:'fixture'};
  assert.equal((await inspect('history',scope,controls)).rows[0].entries[0].textPreview,'answer');
  assert.equal((await inspect('status',scope,controls)).sessionDetails.nativeSessionId,'native');
  const deps = {root:join(root,'jobs'), withSessionLock, run:a=>run(a,()=>assert.fail('must not launch'))};
  const a = {...input(root),executionConfig:{reasoningEffort:'high'}};
  const execute = createRunnerExecutor(deps);
  await assert.rejects(execute(a,{signal:new AbortController().signal}),{code:'RUNTIME_MODULE_MISMATCH'});
  let jobId;
  for (const replay of [false,true]) {
    await assert.rejects(runCollaboration(a,deps),error=>{
      assert.equal(error.code,'RUNTIME_MODULE_MISMATCH');
      assert.doesNotMatch(error.message,/permissionFailure|permission-evidence|shared-send|file:/);
      if(replay)assert.equal(error.details.jobId,jobId);
      jobId=error.details.jobId;
      return true;
    });
  }
  const reader = createCollaborationReader({root:deps.root});
  const saved = await reader.result(jobId);
  assert.equal(saved.state,'failed');
  assert.equal(saved.result.error.code,'RUNTIME_MODULE_MISMATCH');
  assert.doesNotMatch(JSON.stringify(saved),/permissionFailure|permission-evidence|shared-send|file:/);
  assert.equal((await reader.status(jobId)).observationDetails.failureCode,'RUNTIME_MODULE_MISMATCH');
  await assert.rejects(run({...input(root),action:'configure',model:'fixture'},fakeCli),{code:'RUNTIME_MODULE_MISMATCH'});
  assert.equal(await run({...input(root),action:'trace'},fakeCli,{readTrace:()=> 'available'}),'available');
});

async function loadHosts(load) {
  const agy = await load('../../integrations/antigravity-codex-mcp/server.mjs');
  for (const [file, entry] of [
    ['../../integrations/codex-dsh-mcp/server.mjs', 'startCodexDshMcp'],
    ['../agent-collaboration/persistent.js', 'apply'], ['../agent-collaboration/routing.js', 'apply'],
  ]) assert.equal(typeof (await load(file))[entry], 'function');
  return agy;
}

for (const missing of ['codex-mode.mjs', 'public-update.mjs', 'prepareTaskSession']) {
  test(`missing ${missing} keeps history and worker status available and blocks one-shot launch`, async t => {
    const { root, load } = await release(t);
    const method = missing === 'prepareTaskSession';
    if (method) {
      const file = join(root, 'plugins/external-agent-routing/acp-client.js');
      await writeFile(file, (await readFile(file, 'utf8')).replace('export async function prepareTaskSession', 'async function prepareTaskSession'));
    } else await unlink(join(root, 'integrations/acpx', missing));
    const { inspect, execOnce } = await loadHosts(load);
    const { run } = await load('runner.mjs');
    const history = await inspect('history', { cwd:root, session:'fixture' }, historyControls(run, root));
    assert.equal(history.rows[0].entries[0].textPreview, 'answer');
    const { boundOperation } = await load('../../integrations/codex-dsh-mcp/antigravity-worker.mjs');
    const scope = { backend:'antigravity', cwd:root, session:'cdx-ag-fixture' };
    const bindings = join(root, 'bindings');
    await boundOperation({ ...scope, action:'send' }, bindings, () => ({ ok:true, recordId:'r', nativeSessionId:'n' }));
    const status = await boundOperation({ ...scope, action:'status' }, bindings, id => ({
      session:{ name:id.session, cwd:root, recordId:'r', nativeSessionId:'n', model:'saved-model' },
    }));
    assert.equal(status.model, 'saved-model');
    const expected = { code:method ? 'RUNTIME_MODULE_MISMATCH' : 'RUNTIME_MODULE_LOAD_FAILED' };
    await assert.rejects(execOnce({ cwd:root, prompt:'test' }, () => assert.fail('no launcher')), expected);
    const { modelCatalog } = await load('../../integrations/collaboration-mcp-core/model-catalog.mjs');
    const catalog = argv => modelCatalog({ ...scope, signal:new AbortController().signal }, argv);
    if (method) {
      // Catalog needs a working ACP client, but never prepares a task or prompts.
      const result = await catalog([process.execPath, '-e', `
        require('node:readline').createInterface({ input:process.stdin }).on('line', line => {
          const { id, method } = JSON.parse(line);
          if (!['initialize','session/new'].includes(method)) process.exit(1);
          const result = { sessionId:'temporary', configOptions:[{ id:'model', options:[{ value:'demo' }] }] };
          console.log(JSON.stringify({ jsonrpc:'2.0', id, result }));
        });
      `]);
      assert.equal(result.models[0].value, 'demo');
    } else await assert.rejects(catalog([]), expected);
    const { registerRouting } = await load('../external-agent-routing/index.js');
    const providers = new Map(), spec = { command:process.execPath, args:[] };
    registerRouting({ tools:{ register() {} }, subagents:{ registerProvider:p => providers.set(p.name, p) },
      subprocess:{ spawn:() => assert.fail('no spawn') } }, { backends:{ codex:spec, antigravity:spec } }, { defineTool:t => t });
    await assert.rejects(providers.get('local-external-routing-codex').start({ cwd:root }), expected);
  });
}

test('a missing packaged Codex resolver leaves all hosts and Antigravity launch checks available', async t => {
  const { root, load } = await release(t);
  const cli = join(root, 'cli.mjs');
  await writeFile(join(root, 'integrations/acpx/runtime-paths.mjs'), `
    export function resolveAcpxPaths() { return ${JSON.stringify({ cli, directory:root })}; }
    export function resolveAcpxConfigurePaths() {}
  `);
  const { execOnce } = await loadHosts(load);
  const { codexCatalogArgv } = await load('runner.mjs');
  const { noMcp, withExternalLaunch } = await load('external-health.mjs');
  const agy = join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(agy, '', { mode:0o700 });
  const cfg = { loaded:{global:true,project:false}, paths:{mcp:noMcp}, authMethods:[], agents:{
    codex:{argv:[process.execPath,join(root,'integrations/acpx/codex-launch.mjs')]}, antigravity:{argv:[agy,'acp']},
  } };
  const publishConfig = () => writeFile(cli, `console.log(JSON.stringify(${JSON.stringify(cfg)}))`);
  await publishConfig();
  await assert.rejects(execOnce({ cwd:root, prompt:'offline' }), { code:'RUNTIME_MODULE_MISMATCH' });
  assert.equal(await withExternalLaunch({ cwd:root, backend:'antigravity' }, () => true), true);
  const local = join(root, '.local-runtime', 'codex-launch.mjs');
  await mkdir(join(root, '.local-runtime'));
  await writeFile(local, 'throw new Error("must never execute during discovery");');
  cfg.agents.codex.argv[1] = local;
  await publishConfig();
  await assert.rejects(codexCatalogArgv(root), { code:'RUNTIME_MODULE_MISMATCH' });
  const deps = { resolveCodexLaunchPaths: () => ({ codexPath:process.execPath }) };
  const result = await withExternalLaunch({ cwd:root, backend:'codex' }, cfg => cfg.agents.codex, deps);
  assert.deepEqual(result.argv, [process.execPath, local]);
});

test('missing CLI resolver module does not block host startup or stored traces', async t => {
  const { root, load } = await release(t);
  await unlink(join(root, 'integrations/acpx/runtime-paths.mjs'));
  const { execOnce } = await loadHosts(load);
  const { run } = await load('runner.mjs');
  assert.equal(await run({ ...input(root), action:'trace' }, undefined, { readTrace:() => 'saved' }), 'saved');
  await assert.rejects(execOnce({ cwd:root, prompt:'test' }), { code:'RUNTIME_MODULE_LOAD_FAILED' });
});

test('both MCP callers isolate a broken DSH adapter without binding the other execution route', async t => {
  const {root,load}=await release(t);
  const configPath=join(root,'test-policy.json');
  await writeFile(configPath,'{}');
  await writeFile(join(root,'integrations/dsh-acp/index.mjs'),"import './PRIVATE_absent.mjs';");
  const {loadNativeDshService}=await load('../../integrations/collaboration-mcp-core/native-dsh.mjs');
  for (const caller of ['codex','antigravity']) {
    await assert.rejects(loadNativeDshService({root,configPath,caller}),{code:'RUNTIME_MODULE_LOAD_FAILED'});
  }
  const {assertTurnRuntime}=await load('runner.mjs');
  assert.doesNotThrow(assertTurnRuntime);
});

async function isolatedWorker(t) {
  const { root, load, setLifecycle } = await release(t);
  const { runAntigravity } = await load('../../integrations/codex-dsh-mcp/antigravity.mjs');
  const pkg = join(root,'acpx');
  const env = {HOME:root, USERPROFILE:root, DSH_ACPX_PACKAGE_DIR:pkg};
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
  }
  const send = patch => runAntigravity({...input(root),backend:'antigravity',session:'cdx-ag-test',...patch});
  return {root, pkg, setLifecycle, send, bindings:join(root,'.acpx','codex-antigravity')};
}

test('Codex worker reports startup failure before reserving an Antigravity thread', async t => {
  const {setLifecycle,send,bindings} = await isolatedWorker(t);
  await setLifecycle("import './PRIVATE_missing_module.mjs';");
  await assert.rejects(send(),{code:'RUNTIME_MODULE_LOAD_FAILED'});
  await assert.rejects(stat(bindings),{code:'ENOENT'});
  await assert.rejects(send({action:'catalog'}),{code:'DEPENDENCY_MISSING'});
});

test('an approved launcher with a missing ACPX engine cannot strand a fresh Antigravity label', async t => {
  const { root, pkg, setLifecycle, send, bindings } = await isolatedWorker(t);
  const executable = join(root,process.platform==='win32'?'agy.exe':'agy');
  const cfg = {loaded:{global:true,project:false},paths:{mcp:join(root,'integrations/acpx/no-mcp.json')},
    agents:{antigravity:{argv:[executable,'acp']}},authMethods:[]};
  await mkdir(join(pkg,'dist'),{recursive:true});
  await writeFile(executable,'',{mode:0o700});
  await writeFile(join(pkg,'package.json'),'{"name":"acpx","version":"0.23.0","type":"module"}');
  await writeFile(join(pkg,'dist/runtime.js'),'');
  await writeFile(join(pkg,'dist/cli.js'),`console.log(JSON.stringify(${JSON.stringify(cfg)}))`);
  await assert.rejects(send(),{code:'ACPX_OWNED_RUNTIME_INCOMPATIBLE'});
  await assert.rejects(stat(bindings),{code:'ENOENT'});
  // A later explicit job can use that same label once execution is available.
  await setLifecycle(fixtureLifecycle);
  assert.equal((await send({requestId:'after-repair'})).text,'prepared');
  assert.ok((await stat(bindings)).isDirectory());
});

test('three control paths release a broken loader reservation before reopening the channel',async t=>{
  const {root,load,setLifecycle}=await release(t);
  await setLifecycle("import { missing } from './shared-send.mjs';");
  const {run}=await load('runner.mjs');
  const {runAntigravity}=await load('../../integrations/codex-dsh-mcp/antigravity.mjs');
  const jobs=createCollaborationService({root,execute:()=>assert.fail('no prompt')});
  t.after(()=>jobs.close());
  const args={cwd:root,session:'fixture',model:'example'};
  const signal=new AbortController().signal;
  const dsh={...args,action:'configure',backend:'codex'};
  const failCode={code:'RUNTIME_MODULE_MISMATCH'};
  await assert.rejects(configureCodex(args,{service:()=>jobs,run,withSessionLock}),failCode);
  await assert.rejects(dispatchAntigravity('antigravity_session',{...args,action:'configure'},
    {jobs,signal,run:runAntigravity}),failCode);
  await assert.rejects(withActivationAdmission(dsh,()=>run(dsh),{root}),failCode);
  await jobs.close();
  const reopened=createCollaborationService({root,execute:()=>assert.fail('no prompt')});
  t.after(()=>reopened.close());
  for (const [backend,session] of [['codex','agy-fixture'],['antigravity','cdx-ag-fixture'],['codex','fixture']])
    assert.equal(await reopened.withIdleChannel({backend,session,cwd:root},()=>true),true);
  assert.deepEqual((await reopened.list()).jobs,[]);
});

test('missing methods, missing files, and pinned runtime errors have distinct safe codes', async () => {
  const missing = await bindRuntimeModule(Promise.resolve({}),['execute']);
  assert.throws(missing,{code:'RUNTIME_MODULE_MISMATCH'});
  for (const [code,expected] of [['ERR_MODULE_NOT_FOUND','RUNTIME_MODULE_LOAD_FAILED'],
    ['ACPX_OWNED_RUNTIME_INCOMPATIBLE','ACPX_OWNED_RUNTIME_INCOMPATIBLE'], ['PRIVATE','RUNTIME_MODULE_LOAD_FAILED']]) {
    const safe = moduleFailure(Object.assign(new Error('PRIVATE /path'),{code}));
    assert.equal(safe.code,expected);
    assert.doesNotMatch(safe.message,/PRIVATE|path/);
  }
});
