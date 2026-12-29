import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { withActivationAdmission } from './activation-control.mjs';
import { handleRequest, run } from './runner.mjs';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';

async function fixture(t, execute) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'dsh-activation-control-'));
  assert.equal(dirname(root), parent);
  assert.match(basename(root), /^dsh-activation-control-[a-zA-Z0-9]+$/);
  const service = createCollaborationService({root, execute});
  t.after(async () => {await service.close(); await rm(root, {recursive:true, force:true});});
  const id = {backend:'codex', session:'control', cwd:root};
  const a = {...id, action:'configure', model:'native'};
  const send = (patch={}) => service.send({...id, prompt:'fixture', requestId:'send', ...patch});
  const configure = fn => withActivationAdmission(a, fn, {root});
  return {root, id, a, service, send, configure};
}

for(const backend of ['codex','antigravity']) test(`DSH ${backend} controls reject unresolved jobs and pending controls before touching the runner lock`, async t=>{
  const f=await fixture(t,async()=>{throw Object.assign(new Error('not confirmed'),{code:'SESSION_OUTCOME_UNKNOWN'});});
  const job=await f.send({backend});
  assert.equal((await f.service.wait(job.jobId,3000)).job.state,'unknown');
  const pending={...f.id,backend,session:'pending'};
  await f.service.withIdleChannel(pending,()=>({state:'unknown'}));
  for (const id of [{...f.id,backend},pending]) for (const action of ['ensure','configure','close']) {
    const frames=[];
    const ok=await handleRequest(JSON.stringify({...id,action,...(action==='configure' && {model:'native'})}),{
      withActivationAdmission:(a,fn)=>withActivationAdmission(a,fn,{root:f.root}),
      withSessionLock:()=>assert.fail('lock before admission'),run:()=>assert.fail('mutated unresolved session'),
      write:v=>frames.push(v),
    });
    assert.equal(ok,false);assert.equal(frames[0].code,'CHANNEL_BUSY');
  }
});

test('DSH close reserves across the runner lock and retains an unconfirmed close after runner exit',async t=>{
  const f=await fixture(t,()=>assert.fail('unexpected generation'));
  const frames=[];
  const close=run=>handleRequest(JSON.stringify({...f.id,action:'close'}),{
    withActivationAdmission:(a,fn)=>withActivationAdmission(a,fn,{root:f.root}),
    withSessionLock:async(_a,fn)=>{
      await assert.rejects(f.send(),{code:'CHANNEL_BUSY'});
      try { return await fn(); }
      finally { await assert.rejects(f.configure(()=>assert.fail('duplicate control')),{code:'CHANNEL_BUSY'}); }
    },
    run,write:v=>frames.push(v),
  });
  assert.equal(await close(async()=>({ok:true})),true);
  assert.equal(await close(async()=>{throw Object.assign(Error('lost acknowledgement'),{code:'TIMEOUT'});}),false);
  assert.equal(frames.at(-1).code,'TIMEOUT');
  await assert.rejects(f.send(),{code:'CHANNEL_BUSY'});
});

test('cancellation while awaiting close admission leaves no pending control',async t=>{
  const f=await fixture(t,()=>assert.fail('unexpected generation'));
  const controller=new AbortController();
  const a={...f.id,action:'close',signal:controller.signal};
  const service={withIdleChannel:(id,fn)=>f.service.withIdleChannel(id,()=>{
    controller.abort();
    return fn();
  })};
  await assert.rejects(withActivationAdmission(a,()=>assert.fail('no dispatch'),{service}),{name:'AbortError'});
  assert.equal(await f.configure(()=>true),true);
});

test('configuration reserves only its own channel for the full native operation',async t=>{
  const f=await fixture(t,async()=>({ok:true,text:'done'}));
  await f.configure(async()=>{
    await assert.rejects(f.send(),{code:'CHANNEL_BUSY'});
    await assert.rejects(f.configure(()=>assert.fail('duplicate control')),{code:'CHANNEL_BUSY'});
    const other=await f.send({session:'another'});
    assert.equal((await f.service.wait(other.jobId,3000)).job.state,'completed');
    return {ok:true};
  });
  const accepted=await f.send();
  assert.equal((await f.service.wait(accepted.jobId,3000)).job.state,'completed');
});

test('unknown control failures propagate and stay blocked; definite failure may be corrected',async t=>{
  const f=await fixture(t,()=>assert.fail('unexpected generation'));
  const attempt=code=>f.configure(async()=>{throw Object.assign(Error('failure'),{code});});
  await assert.rejects(attempt('CONFIGURATION_FAILED'),{code:'CONFIGURATION_FAILED'});
  assert.equal((await f.configure(async()=>({ok:true}))).ok,true);
  await assert.rejects(attempt('CONFIGURATION_OUTCOME_UNKNOWN'),{code:'CONFIGURATION_OUTCOME_UNKNOWN'});
  await assert.rejects(f.send(),{code:'CHANNEL_BUSY'});
  await assert.rejects(f.configure(()=>assert.fail('unknown must not resume')),{code:'CHANNEL_BUSY'});
});

test('control admission rejects non-control, pre-abort, and missing durable guard without invoking native configuration',async()=>{
  const a={backend:'codex',cwd:resolve('.'),session:'fixture',action:'configure'};
  const forbidden=()=>assert.fail('no service/runner');
  await assert.rejects(withActivationAdmission({...a,action:'send'},forbidden,{createService:forbidden}),{code:'INVALID_INPUT'});
  await assert.rejects(withActivationAdmission({...a,signal:AbortSignal.abort()},forbidden,{createService:forbidden}),{name:'AbortError'});
  let closed=false;
  await assert.rejects(withActivationAdmission(a,forbidden,{createService:()=>({close:async()=>{closed=true;}})}));
  assert.equal(closed,true);
});

test('a cancelled read-only close lookup releases only this control reservation',async t=>{
  const f=await fixture(t,()=>assert.fail());
  const controller=new AbortController();
  const a={...f.id,action:'close',signal:controller.signal};
  await assert.rejects(withActivationAdmission(a,()=>run(a,async argv=>{
    assert.ok(argv.includes('show'));
    controller.abort();
    return {rows:[{schema:'acpx.session.v1',name:a.session,cwd:a.cwd,acpxRecordId:'r',acpSessionId:'id',agents:{codex:{argv:['mock']}}}]};
  }),{service:f.service}),{code:'ABORTED'});
  assert.equal(await f.configure(()=>true),true);
});
