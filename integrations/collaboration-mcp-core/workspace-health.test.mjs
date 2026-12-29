import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorkspaceHealth } from './workspace-health.mjs';
import { operatorProjectAccess, developmentIdentity, projectAccess } from './project-grants.mjs';
import { queryAccess, accessTools } from './access.mjs';

async function fixture(t) {
  const parent = await realpath(tmpdir()), base = await mkdtemp(join(parent,'collab-health-e2e-'));
  t.after(async () => {
    assert.ok(dirname(base) === parent && base.startsWith(join(parent,'collab-health-e2e-')));
    await rm(base,{recursive:true,force:true,maxRetries:4});
  });
  const root = join(base,'auth'), cwd = join(base,'repo');
  await mkdir(cwd);
  const grant = (action='grant',sourceBackend='codex',ttlMinutes=4) => operatorProjectAccess(action,
    {cwd,sourceBackend,backend:'dsh',scope:'develop',...(action==='grant' && {ttlMinutes})}, async()=>true, {root});
  const launch={control:{permissionModes:['workspace-write']},runtimeVersion:'v1'};
  const health = (extra={}) => createWorkspaceHealth({root:join(base,'health'),caller:'codex',policyHash:'a',launch,
    verifyPolicy:async()=>{},identity:id=>developmentIdentity(id,{root}),...extra});
  const deps={projectAccess:id=>projectAccess(id,{root})};
  return {base,grant,cwd,health,deps};
}

test('cached evidence is scoped to grant generation, caller, directory identity, runtime and policy', async t=>{
  const {base,cwd,grant,health}=await fixture(t);
  let count=0;
  const check = (h,refresh=false,session='native-a') => h.check({cwd,nativeSessionId:session,refresh,run:async()=>{count++;return {status:'healthy'};}});
  const h = health();
  await assert.rejects(check(h),{code:'PROJECT_ACCESS_DENIED'});
  await grant(); await grant('grant','antigravity');
  assert.equal((await check(h)).cached,false);
  assert.equal((await check(h)).cached,true);
  assert.equal(count,1);
  assert.equal((await check(h,true)).cached,false);
  for(const override of [{caller:'antigravity'},{policyHash:'b'},{launch:{runtimeVersion:'v2'}}]) {
    assert.equal((await health(override).read(cwd,'native-a')).status,'unchecked');
  }
  await grant('revoke');
  await assert.rejects(check(health()),{code:'PROJECT_ACCESS_DENIED'});
  await grant('grant','codex',5);
  assert.equal((await check(health())).cached,false);
  await health().invalidate({cwd,nativeSessionId:'native-a'});
  assert.equal((await health().read(cwd,'native-a')).status,'unchecked');
  assert.ok(dirname(cwd)===base); await rename(cwd,join(base,'old')); await mkdir(cwd);
  await assert.rejects(check(health()),{code:'PROJECT_ACCESS_DENIED'});
});

test('revocation while checking, invalid private receipts and uncertain controls cannot produce a cache hit', async t=>{
  const {cwd,grant,health}=await fixture(t); await grant();
  const h=health();
  for(const raw of [{status:'healthy',raw:'SECRET'},{status:'healthy',code:'anything'},null,{status:'unknown',code:'WORKSPACE_PROBE_UNKNOWN'}]) {
    await assert.rejects(h.check({cwd,nativeSessionId:'native-a',run:async()=>raw}),{code:'DSH_ACP_CONTROL_UNKNOWN'});
    assert.equal((await h.read(cwd,'native-a')).status,'unchecked');
  }
  await assert.rejects(h.check({cwd,nativeSessionId:'native-a',run:async()=>{await grant('revoke');return {status:'healthy'};}}),{code:'PROJECT_ACCESS_DENIED'});
});

test('six routes: access is observational; checks cannot turn prerequisites into healthy, escalate or switch sessions', async t=>{
  const {cwd,grant,deps}=await fixture(t);
  for(const source of ['codex','antigravity','dsh']) {
    const check = accessTools(source).find(t=>t.name==='collab_check_workspace');
    let calls=0,locked=false;
    for(const backend of check.inputSchema.properties.backend.enum) {
      const reads=[];
      const native=async()=>({accessModes:async()=>['workspace-write','read-only'],authorize:async id=>id,
        health:async id=>{reads.push(id);return {status:'stale',raw:'SECRET'};},
        probe:async id=>{assert.ok(locked);assert.equal(id.session,source==='codex'?'cdx-test':'agy-test');assert.equal(id.namespace,source==='codex'?'codex':undefined);
          calls++;return {status:'permission-blocked',code:'WINDOWS_WORKSPACE_GRANT_DENIED',raw:'SECRET'};}});
      const service=async()=>({withIdleChannel:async(id,fn)=>{assert.equal(id.backend,'dsh');locked=true;try{return await fn();}finally{locked=false;}}});
      const options={...deps,native,service,externalCheck:async()=>{calls++;return {status:'unchecked',code:'EXTERNAL_PROBE_UNAVAILABLE',raw:'SECRET'};}};
      const run=(other={})=>queryAccess(source,check.name,{cwd,backend,...other},options);
      const read=(other={})=>queryAccess(source,'collab_access',{cwd,backend,...other},options);
      const before=calls;
      assert.equal((await read()).workspaceHealth.status,'unchecked');
      assert.deepEqual(reads,[]);
      await assert.rejects(read({session:'../bad'}),{code:'INVALID_INPUT'});
      for(const invalid of [{command:'echo bad'},{mode:'workspace-write'},{session:'../bad'},{root:cwd},{refresh:false}]) await assert.rejects(run(invalid),{code:'INVALID_INPUT'});
      if(backend==='dsh') {
        await assert.rejects(run(),{code:'PROJECT_ACCESS_DENIED'});
        await grant('grant',source);
        const cached=await read(); assert.deepEqual(cached.workspaceHealth,{status:'stale'});
        await read({session:'test'});
        assert.deepEqual(reads,['default','test'].map(label=>({cwd:cached.cwd,
          session:(source==='codex'?'cdx-':'agy-')+label,...(source==='codex'&&{namespace:'codex'})})));
        assert.equal(calls,before);
        const value=await run({session:'test',refresh:true});
        assert.deepEqual(value.workspaceHealth,{status:'permission-blocked',code:'WINDOWS_WORKSPACE_GRANT_DENIED'});
      } else {
        await assert.rejects(read({session:'test'}),{code:'INVALID_INPUT'});
        const value=await run();
        assert.deepEqual(value.workspaceHealth,{status:'unchecked',code:'EXTERNAL_PROBE_UNAVAILABLE'});
        options.externalCheck=async()=>({status:'healthy'});
        await assert.rejects(run(),{code:'PROJECT_ACCESS_UNSUPPORTED'});
      }
      assert.equal(calls,before+1);
    }
  }
});
