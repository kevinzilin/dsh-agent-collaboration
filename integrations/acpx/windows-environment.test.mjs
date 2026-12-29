import test from 'node:test';
import assert from 'node:assert/strict';
import { windowsEnvironment } from './windows-environment.mjs';

test('only the Codex child receives a system shell and a new per-launch scratch root',()=>{
  const env={SystemRoot:'C:\\Windows', LOCALAPPDATA:'C:\\user\\Local', TEMP:'D:\\old',PYTHONPATH:'D:\\existing',
    CODEX_POWERSHELL_PATH:'C:\\user\\Local\\Microsoft\\WindowsApps\\pwsh.exe', CODEX_HOME:'D:\\auth'};
  const original={...env};
  let n=0;
  const make=()=>windowsEnvironment(env,{exists:()=>true,allocate:p=>p+(++n)});
  const first=make(), next=make();
  assert.deepEqual(env,original);
  assert.deepEqual(windowsEnvironment({ SYSTEMROOT:env.SystemRoot, LocalAppData:env.LOCALAPPDATA,
    pythonpath:env.PYTHONPATH, codex_powershell_path:env.CODEX_POWERSHELL_PATH },
    {exists:()=>true,allocate:()=>first.TEMP}),first);
  assert.equal(first.CODEX_POWERSHELL_PATH,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(first.TEMP,'C:\\user\\Local\\Temp\\acp-turn-1');
  assert.notEqual(first.TEMP,next.TEMP);
  assert.ok([first.TMP,first.TMPDIR,first.DSH_ACP_TEMP].every(dir=>dir===first.TEMP));
  assert.match(first.PYTHONPATH,/^D:\\existing;.+windows-python[\\/]?$/);
  assert.equal(first.CODEX_HOME,undefined);
  const real='C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  assert.equal(windowsEnvironment({...env,CODEX_POWERSHELL_PATH:real},{exists:f=>f===real}).CODEX_POWERSHELL_PATH,real);
  assert.deepEqual(windowsEnvironment(env,{exists:()=>false}),{});
});
