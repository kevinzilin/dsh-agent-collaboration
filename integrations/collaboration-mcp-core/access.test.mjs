import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { operatorProjectAccess, projectAccess } from './project-grants.mjs';
import { accessTools, authorizeExternalAccess, authorizeFullApproval, authorizeNativeAccess, checkNativeMode, queryAccess, resolveAccess, withAccessGuidance } from './access.mjs';
import { apply } from '../../plugins/persistent-agents/index.js';
import { runCollaboration } from '../../plugins/persistent-agents/collaboration-worker.mjs';
import { createNativeDshTools } from './native-dsh.mjs';

async function fixture(t) {
  const tmp = await realpath(tmpdir()), dir = await mkdtemp(join(tmp, 'collab-access-'));
  const root = join(dir, 'auth'), cwd = join(dir, 'repo');
  await mkdir(cwd);
  t.after(async () => {
    assert.ok(dirname(dir) === tmp && dir.startsWith(join(tmp, 'collab-access-')));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const deps = { projectAccess: input => projectAccess(input, { root }),
    native: async () => ({ accessModes: async () => ['read-only', 'workspace-write'] }) };
  const set = (sourceBackend, backend, scope, action = 'grant') => operatorProjectAccess(action,
    { sourceBackend, backend, cwd, scope, ...(action === 'grant' && { ttlMinutes: 1 }) }, async () => true, { root });
  return { cwd, dir, deps, set };
}

test('capability discovery fixes direction, gates only supported modes and cannot issue grants', async t => {
  const { cwd, deps, set } = await fixture(t);
  for (const from of ['codex', 'antigravity', 'dsh']) {
    const [tool] = accessTools(from);
    assert.equal(tool.inputSchema.properties.backend.enum.length, 2);
    for (const backend of tool.inputSchema.properties.backend.enum) {
      assert.notEqual(from, backend);
      const q = extra => queryAccess(from, 'collab_access', { cwd, backend, ...extra }, deps);
      const initial = await q();
      assert.ok(initial.read && initial.review && !initial.inspection && !initial.develop && !initial.full);
      if(backend==='codex')assert.equal(initial.enforcement,'codex-mode-readback-and-acp-approvals');
       assert.equal(initial.supported.develop, true);
      assert.equal(initial.supported.full, backend !== 'dsh');
      for (const extra of [{ root: cwd }, { sourceBackend: 'dsh' }, { backend: from }, { grant: true }]) await assert.rejects(q(extra), { code: 'INVALID_INPUT' });
      for (const access of ['develop', 'full']) {
        if (initial.supported[access]) {
          await set(from, backend, access);
          assert.equal((await q())[access], true);
          const resolved = resolveAccess(from, backend, { access });
          assert.deepEqual(resolved, access === 'develop' ? (backend === 'dsh' ? { permissionMode:'workspace-write' } : { permissions:'approve-writes' }) : { permissions:'approve-all' });
          await set(from, backend, access, 'revoke');
          assert.equal((await q())[access], false);
        } else {
          const resolved = resolveAccess(from, backend, { access });
          assert.deepEqual(resolved, { permissionMode: 'danger-full-access' });
          await set(from, backend, access);
          assert.equal((await q())[access], false);
          await set(from, backend, access, 'revoke');
        }
      }
      assert.throws(() => resolveAccess(from, backend, { access:'review', permissions:'approve-all' }), { code:'INVALID_INPUT' });
    }
  }
  assert.equal((await queryAccess('codex', 'collab_access', { cwd, backend:'dsh' }, { ...deps, native: async () => { throw Error('secret'); } })).read, false);
});

test('full-only native mode requires both grants and operator opt-in to support develop', async () => {
  const cwd = process.cwd(), grants = { cwd, full: true, develop: true, unsandboxedDevelop: true };
  const query = overrides => queryAccess('codex', 'collab_access', { cwd, backend: 'dsh' }, {
    projectAccess: async () => ({ ...grants, ...overrides }),
    native: async () => ({ accessModes: async () => ['danger-full-access'] }),
  });
  assert.equal((await query()).develop, true);
  for (const missing of ['full', 'develop', 'unsandboxedDevelop']) {
    const result = await query({ [missing]: false });
    assert.equal(result.develop, false);
    assert.equal(result.full, missing !== 'full');
  }
});

test('operator review grant enables bounded metadata, not file bodies, write approval or other directions', async t => {
  const { cwd, deps, set } = await fixture(t);
  const inspect = (source = 'codex', more = {}, extra = {}) => queryAccess(source, 'collab_inspect', { cwd, backend:'antigravity', operation:'list', ...more }, { ...deps, ...extra });
  await assert.rejects(inspect(), { code:'PROJECT_ACCESS_DENIED' });
  await set('codex', 'antigravity', 'review');
  await writeFile(join(cwd, 'sample'), 'private');
  const result = await inspect();
  assert.deepEqual(result.entries, [{ name:'sample', type:'file' }]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  await assert.rejects(inspect('dsh'), { code:'PROJECT_ACCESS_DENIED' });
  await assert.rejects(inspect('codex', { command:'git status' }), { code:'INVALID_INPUT' });
  await assert.rejects(inspect('codex', {}, { inspectProject: async () => {
    await set('codex','antigravity','review','revoke'); return { private:true };
  } }), { code:'PROJECT_ACCESS_DENIED' });
});

test('native idle changes use the same binding; legacy workspace write is subject to the same revocation check', async t => {
  const { cwd, deps, set } = await fixture(t);
  for (const caller of ['codex','antigravity']) {
    let locked = false;
    const native = async () => ({ authorize: async id => id, async configure(id) {
      assert.ok(locked);
      await checkNativeMode(caller, id.cwd, id.permissionMode, deps);
      return id;
    }});
    const service = async () => ({ async withIdleChannel(id, fn) { assert.equal(id.cwd, cwd); locked = true; try { return await fn(); } finally { locked = false; } } });
    const call = createNativeDshTools({ caller, native, service });
    const change = settings => call('dsh_session', { action:'configure', cwd, session:'audit', ...settings });
    await assert.rejects(change({ access:'develop' }), { code:'PROJECT_ACCESS_DENIED' });
    await set(caller, 'dsh', 'develop');
    const write = await change({ access:'develop' });
    assert.equal(write.permissionMode, 'workspace-write');
    await set(caller, 'dsh', 'develop','revoke');
    await assert.rejects(change({ permissionMode:'workspace-write' }), { code:'PROJECT_ACCESS_DENIED' });
    const read = await change({ access:'review' });
    assert.equal(read.session, write.session);
    assert.equal(read.permissionMode, 'read-only');
  }
});

test('DSH exposes read-only access tools and rechecks full approval after activation before execution', async t => {
  const { cwd, dir, deps, set } = await fixture(t);
  const tools = new Map(); let activation;
  await apply({ tools:{ register:tool=>tools.set(tool.name,tool) }, workingDirectory:{ ensure:async()=>cwd },
    subagents:{ registerProvider(){}, async startActivation(input){ activation=input; return {name:'child'}; } } },
    {runtimeDir:cwd},{defineTool:t=>t,subprocessRunHandle:x=>x,accessDeps:deps});
  const exec = {agent:{},signal:new AbortController().signal};
  const req = {backend:'codex',cwd,access:'full',prompt:'offline',description:'offline'};
  const send = () => tools.get('external_subagent_send').execute(req,exec);
  await assert.rejects(send(),{code:'PROJECT_ACCESS_DENIED'});
  assert.equal(activation,undefined);
  await set('dsh','codex','full');
  assert.equal((await tools.get('collab_access').execute({backend:'codex',cwd},exec)).full,true);
  await send();
  assert.equal(activation.agentOptions.permissions,'approve-all');
  await set('dsh','codex','full','revoke');
  await assert.rejects(runCollaboration({...activation.agentOptions,cwd,action:'send',prompt:'offline',requestId:'worker-check'}, {
    root:join(dir,'jobs'),withSessionLock:(_args,fn)=>fn(), authorizeFullApproval:(path,target)=>authorizeFullApproval(path,target,deps),
    run:()=>assert.fail('revocation must stop execution'),
  }),{code:'PROJECT_ACCESS_DENIED'});
});

test('read approval guidance does not mutate input or constrain development requests', () => {
  for(const backend of ['codex','antigravity','dsh']){
    const input={backend,permissions:'approve-reads',prompt:'local code review',executionConfig:{permissionMode:'read-only'}};
    const {prompt}=withAccessGuidance(input);
    assert.equal(prompt.includes('Do not invoke a shell'),backend!=='codex');
    assert.equal(prompt.includes('git --no-pager diff'),backend==='codex');
    assert.doesNotMatch(prompt, /\[REVIEW:/);
    assert.ok(prompt.endsWith('\n\n'+input.prompt));
    assert.equal(input.prompt,'local code review');
  }
  const input={permissions:'approve-reads',prompt:'audit'};
  assert.match(withAccessGuidance(input).prompt,/Do not invoke a shell.*\n\naudit$/);
  assert.equal(input.prompt,'audit');
  const full = {permissions:'approve-all'};
  assert.equal(withAccessGuidance(full),full);
  const task={backend:'dsh',prompt:'edit and verify'};
  assert.match(withAccessGuidance(task, 'read-only').prompt, /Do not invoke a shell/);
  assert.match(withAccessGuidance(task, 'workspace-write').prompt, /Win32 5.*Stop command attempts.*\n\nedit and verify$/);
  assert.doesNotMatch(withAccessGuidance(task, 'workspace-write').prompt, /Do not invoke a shell/);
});

test('operator unsandboxedDevelop routes develop/full to unsandboxed modes while preserving read-only reviews and full monitoring', async t => {
  const { cwd, dir } = await fixture(t);
  const policyPath = join(dir, 'operator-policy.json');
  const authRoot = join(dir, 'auth-unsandboxed');
  await writeFile(policyPath, JSON.stringify({
    schemaVersion: 2, approved: true, workspacePolicy: { mode: 'explicit-cwd' },
    permissionModes: ['read-only', 'workspace-write', 'danger-full-access'],
    defaultPermissionMode: 'danger-full-access',
    collaboration: { defaultAccess: 'full', mutualDispatch: true, unsandboxedDevelop: true },
  }));
  const policyAccess = input => projectAccess(input, { root: authRoot, policyPath });
  const devCodex = await authorizeExternalAccess('antigravity', 'codex', { cwd, access: 'develop', prompt: 'build' }, policyAccess);
  assert.equal(devCodex.permissions, 'approve-all');
  const reviewCodex = await authorizeExternalAccess('antigravity', 'codex', { cwd, access: 'review', prompt: 'inspect' }, policyAccess);
  assert.equal(reviewCodex.permissions, 'approve-reads');
  const devDsh = await authorizeNativeAccess('antigravity', { cwd, access: 'develop', prompt: 'build' }, policyAccess);
  assert.equal(devDsh.permissionMode, 'danger-full-access');
  const reviewDsh = await authorizeNativeAccess('antigravity', { cwd, access: 'review', prompt: 'inspect' }, policyAccess);
  assert.equal(reviewDsh.permissionMode, 'read-only');
  const capability = await queryAccess('antigravity', 'collab_access', { cwd, backend: 'dsh' }, {
    projectAccess: policyAccess,
    native: async () => ({ accessModes: async () => ['read-only', 'workspace-write', 'danger-full-access'] }),
  });
  assert.equal(capability.full, true);
  assert.equal(capability.develop, true);
  assert.equal(capability.unsandboxedDevelop, true);
  assert.equal(capability.supported.full, true);
  const monitored = await runCollaboration({
    action: 'send', backend: 'codex', cwd, session: 'default', requestId: 'monitored-full',
    prompt: 'public full task', permissions: 'approve-all', monitorFull: true, timeout: 10,
  }, {
    root: join(dir, 'jobs-full'),
    withSessionLock: (_a, fn) => fn(),
    projectAccess: policyAccess,
    run: async a => {
      assert.equal(a.permissions, 'approve-all');
      assert.equal(typeof a.onEvent, 'function');
      await a.onEvent({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: 'visible progress' });
      return { ok: true, text: 'visible final answer' };
    },
  });
  assert.equal(monitored.jobState, 'completed');
  assert.equal(monitored.metadataOnly, undefined);
});
