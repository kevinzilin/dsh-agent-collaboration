import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { delegatedAgyArgv, run, validate } from './runner.mjs';

const cwd = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const input = {backend:'antigravity', cwd, session:'cdx-ag-123', action:'send', prompt:'offline fixture'};
function guard(t, enabled = true) {
  const key = 'DSH_COLLAB_CODEX_TO_AGY';
  const previous = process.env[key];
  if (enabled) process.env[key] = '1'; else delete process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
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
  validate({...input,action:'status',session:'default'});
  validate({...input,backend:'codex'});
});

test('delegated discovery and mutations use only the trusted AGY path, never project settings', async t => {
  guard(t);
  const root = await mkdtemp(join(tmpdir(),'agy-guard-'));
  const before = process.env.DSH_AGY_PATH;
  t.after(async () => {
    if (before === undefined) delete process.env.DSH_AGY_PATH;
    else process.env.DSH_AGY_PATH = before;
    await rm(root,{recursive:true,force:true});
  });
  const exe = join(root,process.platform==='win32'?'agy.exe':'agy');
  await writeFile(exe,'',{mode:0o700});
  await writeFile(join(root,'.acpxrc.json'),JSON.stringify({agents:{antigravity:{command:process.execPath}}}));
  process.env.DSH_AGY_PATH = exe;
  assert.deepEqual(await delegatedAgyArgv(root),[exe,'acp']);
  const calls = [];
  const capture = a => { calls.push(a.action); assert.deepEqual(a.argv,[exe,'acp']); return {ok:true}; };
  const lifecycle = {ensureSession:capture,sendTurn:capture,configureSession:capture,closeSession:capture};
  const invoke = patch => run({...input,cwd:root,...patch}, undefined, {lifecycle});
  for (const action of ['ensure','send','configure','close']) {
    const patch = {action,...(action==='configure' && {model:'neon'})};
    await invoke(patch);
    await assert.rejects(invoke({...patch,argv:[process.execPath]}),{code:'INVALID_INPUT'});
  }
  process.env.DSH_AGY_PATH = process.execPath;
  await assert.rejects(delegatedAgyArgv(root),{code:'RUNTIME_PATH_INVALID'});
  await assert.rejects(invoke({}),{code:'RUNTIME_PATH_INVALID'});
  assert.deepEqual(calls,['ensure','send','configure','close']);
});
