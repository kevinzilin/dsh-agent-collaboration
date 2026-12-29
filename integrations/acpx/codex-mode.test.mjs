import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmCodexMode } from './codex-mode.mjs';

test('per-turn ACP approval never implicitly enables unrestricted Codex access', async () => {
  for (const [permissions, expected] of [[undefined,'read-only'],['deny-all','read-only'],
    ['approve-reads','read-only'],['approve-writes','workspace-write'],['approve-all','agent-full-access']]) {
    const response = { configOptions: [{ id:'mode', currentValue:expected }] };
    let requested;
    assert.equal(await confirmCodexMode({ permissions, setMode:value => { requested=value; return response; } }), response);
    assert.equal(requested, expected);
  }
});

test('no empty, ambiguous, unsupported or different mode acknowledgement is accepted', async () => {
  const read = {id:'mode',currentValue:'read-only'}, write = {id:'mode',currentValue:'workspace-write'};
  for (const response of [{}, {mode:'read-only'}, {configOptions:[write]}, {configOptions:[read,write]},
    {configOptions:[read,read]}, {configOptions:[{...read,id:'other'}]}, undefined]) {
    await assert.rejects(confirmCodexMode({permissions:'approve-reads',setMode:()=>{
      if (!response) throw Error('PRIVATE');
      return response;
    }}), error => error.code==='CODEX_MODE_UNCONFIRMED' && !error.message.includes('PRIVATE'));
  }
});

test('cancellation before or during readback prevents admission', async () => {
  const controller=new AbortController();
  const aborted=new Error('cancelled');
  await assert.rejects(confirmCodexMode({signal:controller.signal,setMode:()=>{
    controller.abort(aborted);
    return {configOptions:[{id:'mode',currentValue:'read-only'}]};
  }}),aborted);
  await assert.rejects(confirmCodexMode({signal:controller.signal,setMode:()=>assert.fail()}),aborted);
});
