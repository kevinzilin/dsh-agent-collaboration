import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchDsh } from './launcher.mjs';
import { createDshAcpService } from './index.mjs';
import { createNativeDshTools } from '../collaboration-mcp-core/native-dsh.mjs';
import { createCollaborationService } from '../collab-core/index.mjs';
import { trustedPowerShell } from '../../plugins/native-acp-control/windows-powershell.mjs';

test('launcher drains large stderr and exposes only its presence', async t => {
  const transport = launchDsh({ executable: process.execPath, args: ['-e', "process.stderr.write('private'.repeat(300000))"] });
  t.after(() => transport.dispose());
  assert.deepEqual(transport.diagnostics(), { stderrObserved: false });
  assert.equal((await once(transport.child, 'close'))[0], 0);
  assert.deepEqual(transport.diagnostics(), { stderrObserved: true });
});

test('only Windows ACP control children receive the pinned shell, without reordering their PATH', async () => {
  const path = 'D:\\bundled\\powershell;D:\\project-tools';
  const parentPath = process.env.PATH;
  const env = { [process.platform==='win32'?'Path':'PATH']:path, ...(process.env.LOCALAPPDATA && { LOCALAPPDATA:process.env.LOCALAPPDATA }) };
  const print = 'console.log(JSON.stringify({shell:process.env.DSH_ACP_PWSH_PATH,path:process.env.PATH}))';
  for (const control of [undefined,{permissionModes:['read-only','workspace-write']}]) {
    const transport = launchDsh({executable:process.execPath,args:['-e',print],env,control});
    const { child } = transport;
    try {
      let data = '';
      child.stdout.on('data', chunk => { data += chunk; });
      const [code] = await once(child,'close');
      assert.equal(code,0);
      const result = JSON.parse(data);
      assert.equal(result.path,path);
      if (control && process.platform === 'win32') assert.equal(trustedPowerShell(result.shell,env.LOCALAPPDATA),true);
      else assert.equal(result.shell,undefined);
    } finally { await transport.dispose(); }
  }
  assert.equal(process.env.PATH,parentPath);
  assert.equal(env.DSH_ACP_PWSH_PATH,undefined);
});

test('missing trusted PowerShell releases only the pre-launch control and permits an explicit retry on the same connection', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-launch-'));
  const ledger = join(cwd, 'ledger');
  const jobs = createCollaborationService({ root:join(cwd, 'jobs'), execute:() => assert.fail('no prompt') });
  const trustedConfig = {
    schemaVersion:2, approved:true, profileScope:'fixture', policyRevision:'test',
    workspacePolicy:{ mode:'explicit-cwd' }, allowedSelections:[{model:'fixture'}], defaultSelection:{model:'fixture'},
    permissionPolicy:'reject-all', permissionModes:['read-only'], defaultPermissionMode:'read-only', mcpServers:[],
    launch:{ executable:process.execPath, args:[], control:{permissionModes:['read-only']} },
  };
  let repaired = false, launches = 0;
  const configOptions = [{ id:'model', type:'select', currentValue:'fixture', options:[{value:'fixture'}] }];
  const adapter = createDshAcpService({ root:ledger, trustedConfig, clientFactory(config) {
    launches++;
    if (!repaired) return launchDsh(config, { platform:'win32', findPowerShell:() => undefined });
    return {
      async initialize() {}, async dispose() {}, configuration:() => configOptions,
      async request(method) {
        assert.equal(method, 'session/new');
        return { sessionId:'native', configOptions };
      },
      async control(_method, id) { return { ...id, permissionMode:'read-only', sandboxMode:'read-only', approvalPolicy:'ask' }; },
    };
  } });
  t.after(async () => { await jobs.close(); await adapter.dispose(); await rm(cwd, {recursive:true,force:true}); });
  const tool = createNativeDshTools({ native:() => adapter, service:() => jobs });
  const invoke = action => tool('dsh_session', { cwd, action, ...(action === 'configure' && { model:'fixture' }) });
  for (const action of ['ensure','config','configure']) {
    await assert.rejects(invoke(action), { code:'DSH_ACP_LAUNCH_FAILED' });
    assert.equal((await invoke('status')).state, 'absent');
    assert.deepEqual(await readdir(ledger), []);
  }
  assert.equal(launches, 3);
  repaired = true;
  assert.equal((await invoke('ensure')).state, 'idle');
  assert.equal(launches, 4);
  assert.equal((await invoke('config')).nativeSessionId, 'native');
  assert.equal(launches, 4);
});

test('a launch error without pre-spawn proof or with unresolved cleanup cannot release a native control', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-launch-unknown-'));
  const jobs = createCollaborationService({ root:cwd, execute:() => assert.fail('no prompt') });
  t.after(async () => { await jobs.close(); await rm(cwd, {recursive:true,force:true}); });
  for (const [session, flags] of [['after', {}], ['cleanup', { beforeLaunch:true, details:{cleanupErrors:[{}]} }]]) {
    const id = { backend:'dsh', cwd, session };
    const failure = Object.assign(Error('unconfirmed'), { code:'DSH_ACP_LAUNCH_FAILED', ...flags });
    await assert.rejects(jobs.withIdleChannel(id, () => { throw failure; }), e => e === failure);
    await assert.rejects(jobs.withIdleChannel(id, () => assert.fail('no second control')), { code:'CHANNEL_BUSY' });
  }
});
