// Explicit offline gate. No ACP dispatch, model, user config, project or history.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { windowsEnvironment } from '../integrations/acpx/windows-environment.mjs';
import { resolveCodexLaunchPaths } from '../integrations/acpx/runtime-paths.mjs';

assert.equal(process.platform,'win32','This check requires native Windows');
const {codexPath} = resolveCodexLaunchPaths();
const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'acp-offline-'));
const work = join(root,'project');
const home = join(root,'codex');
const env = {};
for (const [k,v] of Object.entries(process.env)) {
  if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMDATA|HOMEDRIVE|HOMEPATH|TEMP|TMP)$/i.test(k)) env[k] = v;
}
const original = { ...env, SystemRoot:process.env.SystemRoot, LOCALAPPDATA:process.env.LOCALAPPDATA };
const patch = windowsEnvironment(original);
try {
  mkdirSync(work);
  mkdirSync(home);
  Object.assign(env,patch,{CODEX_HOME:home, PYTHONDONTWRITEBYTECODE:'1',
    NPM_CONFIG_OFFLINE:'true', NPM_CONFIG_CACHE:join(work,'cache'),
    NPM_CONFIG_USERCONFIG:join(work,'empty.npmrc'), NPM_CONFIG_UPDATE_NOTIFIER:'false'});
  const version=spawnSync(codexPath,['--version'],{cwd:work,env,windowsHide:true,encoding:'utf8'});
  assert.equal(version.status,0);
  console.log(version.stdout.trim(),process.env.CODEX_PATH?'CODEX_PATH':'package');
  const shell = await selectedShell();
  console.log('Launcher preference:',patch.CODEX_POWERSHELL_PATH,'\nRestricted shell:',shell);
  const outside=spawnSync('python',['-c',[
    'import ctypes, nt, os',
    'assert not ctypes.windll.advapi32.IsTokenRestricted(ctypes.c_void_p(-4))',
    'assert os.mkdir is nt.mkdir',
    'from multiprocessing import Pipe',
    'a,b = Pipe(); a.close(); b.close()',
  ].join('\n')],{cwd:work,env,windowsHide:true,encoding:'utf8'});
  assert.equal(outside.status,0,outside.stderr || outside.error?.message);
  console.log('Normal Python keeps native mkdir and can open Pipe()');
  const put = (file,text) => writeFileSync(join(work,file),text);
  put('empty.npmrc','');
  const init = spawnSync('git',['init','--quiet'],{cwd:work,env,windowsHide:true,encoding:'utf8'});
  assert.equal(init.status,0,init.stderr || init.error?.message);
  put('paths.py',String.raw`import ctypes, nt, os, sys, tempfile
from pathlib import Path
from multiprocessing import Pipe

assert ctypes.windll.advapi32.IsTokenRestricted(ctypes.c_void_p(-4))
scratch = Path(os.environ["DSH_ACP_TEMP"])
assert Path(tempfile.gettempdir()) == scratch
native = sys.flags.no_site
if native:
    assert os.mkdir is nt.mkdir
label = "native" if native else "launcher"
for base, parent in (("scratch", scratch), ("project", Path.cwd())):
    for mode in (0o777, 0o700):
        directory = parent / f"{label}-{mode:o}"
        stage = "mkdir"
        try:
            directory.mkdir(mode=mode)
            stage = "write child"
            (directory / "file").write_text("ok")
        except PermissionError as error:
            print(label, base, oct(mode), stage, error.strerror, "errno", error.errno)
            if mode != 0o700 or (not native and base == "scratch"):
                raise
        else:
            print(label, base, oct(mode), "OK")
try:
    a, b = Pipe()
except PermissionError as error:
    if error.winerror != 5:
        raise
    print(label, "LIMIT multiprocessing.Pipe() WinError", error.winerror)
else:
    a.close()
    b.close()
    print(label, "Pipe() OK")
`);
  put('test_temp.py',String.raw`import os
import pathlib
import tempfile
import ctypes
import sys

def test_sandbox_temp(tmp_path, tmp_path_factory):
    assert sys.version_info >= (3, 13)
    assert ctypes.windll.advapi32.IsTokenRestricted(ctypes.c_void_p(-4))
    assert tempfile.gettempdir() == os.environ['DSH_ACP_TEMP']
    assert pathlib.Path(tempfile.gettempdir()).resolve() in tmp_path.parents
    for folder in (tmp_path, tmp_path_factory.mktemp("plain", numbered=False)):
        probe = folder / "ok.txt"
        probe.write_text("ok")
        assert probe.read_text() == "ok"
        with tempfile.TemporaryDirectory(dir=folder) as nested:
            (pathlib.Path(nested) / "test").touch()
        assert not os.path.exists(nested)
    outside = pathlib.Path.cwd().parent / "outside.txt"
    try:
        outside.write_text("cannot write")
    except PermissionError:
        pass
    else:
        raise AssertionError("workspace allowed a sibling write")
    for _ in range(3):
        with tempfile.TemporaryDirectory() as folder:
            f = pathlib.Path(folder) / 'scratch'
            f.write_text('ok')
            assert f.read_text() == 'ok'
        assert not os.path.exists(folder)

def test_mkdir_scope(tmp_path):
    # Observe the native request before Windows applies the DACL. Keep this
    # check independent of whether a particular account can open private dirs.
    class Observed(Exception):
        pass
    def audit(event, args):
        if event == "os.mkdir" and os.fsdecode(args[0]).endswith("scope-probe"):
            raise Observed(args[1])
    sys.addaudithook(audit)
    for parent, mode in ((pathlib.Path.cwd(), 0o700), (tmp_path, 0o750),
                         (pathlib.Path(tempfile.gettempdir()) / "..", 0o700)):
        try:
            (parent / "scope-probe").mkdir(mode=mode)
        except Observed as event:
            assert event.args == (mode,)
        else:
            raise AssertionError("missing native mkdir event")
`);
  put('package.json',JSON.stringify({name:'offline-check',private:true,scripts:{build:'node build.cjs'}}));
  put('build.cjs',"require('node:fs').writeFileSync('built.txt','ok')");
  put('probe.ps1',String.raw`$ErrorActionPreference = 'Stop'
function Confirm-Exit { if ($LASTEXITCODE -ne 0) { throw "Child exited $LASTEXITCODE" } }
Write-Output "SHELL_OK"
git --version
Confirm-Exit
git --no-optional-locks status --short
Confirm-Exit
python -S paths.py
Confirm-Exit
python paths.py
Confirm-Exit
node --version
Confirm-Exit
Write-Output 'SANDBOX_OK'
`);
  put('capture.ps1',String.raw`$ErrorActionPreference = 'Stop'
$version = (& node --version)
if ($LASTEXITCODE -ne 0 -or -not $version) { throw 'No captured stdout' }
Write-Output "CAPTURE_OK $version"
`);
  for (const command of ['npm','npm.cmd']) {
    put('build-'+command+'.ps1',`$ErrorActionPreference = 'Stop'
${command} --offline run build
if ($LASTEXITCODE -ne 0 -or (Get-Content -LiteralPath 'built.txt') -ne 'ok') { throw 'Build failed' }
Write-Output 'BUILD_OK'
`);
  }
  put('pytest.ps1', String.raw`$ErrorActionPreference = 'Stop'
python -m pytest test_temp.py
$regular = $LASTEXITCODE
$cache = Test-Path -LiteralPath '.pytest_cache/v/cache/nodeids' -PathType Leaf
python -m pytest -W error test_temp.py
$strict = $LASTEXITCODE
Write-Output "pytest default=$regular cache=$cache strict=$strict"
if ($regular -ne 0 -or $strict -ne 0 -or -not $cache) { exit 1 }
Write-Output 'PYTEST_OK'
`);
  put('read.ps1', String.raw`$ErrorActionPreference = 'Stop'
if (-not (Get-Content -LiteralPath 'package.json')) { throw 'read failed' }
try { [IO.File]::WriteAllText((Join-Path $PWD 'forbidden.txt'),'check') }
catch [UnauthorizedAccessException] { Write-Output 'READ_ONLY_OK'; exit 0 }
throw 'read-only workspace was writable'
`);
  const failures = [];
  function check(profile,script,marker) {
    const child=spawnSync(codexPath,['sandbox','-P',profile,'-C',work,'-c','windows.sandbox="unelevated"',
      '--',shell,'-NoProfile','-NonInteractive','-File',join(work,script)],
      {cwd:work,env,windowsHide:true,timeout:90000,encoding:'utf8'});
    console.log(profile,script,child.stdout);
    if (child.stderr) process.stderr.write(child.stderr);
    if (child.error || child.status !== 0 || !child.stdout.includes(marker))
      failures.push(profile+' '+script+' '+(child.error?.message ?? 'exit='+child.status));
  }
  check(':workspace','probe.ps1','SANDBOX_OK');
  check(':workspace','capture.ps1','CAPTURE_OK');
  for (const command of ['npm','npm.cmd']) {
    rmSync(join(work,'built.txt'),{force:true});
    check(':workspace','build-'+command+'.ps1','BUILD_OK');
  }
  check(':read-only','read.ps1','READ_ONLY_OK');
  assert.ok(!existsSync(join(work,'forbidden.txt')));
  check(':workspace','pytest.ps1','PYTEST_OK');
  assert.ok(!existsSync(join(root,'outside.txt')));
  if (failures.length) throw Error('Failed checks: '+failures.join(', '));
} finally {
  rmSync(root,{recursive:true,force:true,maxRetries:3});
  if (patch.DSH_ACP_TEMP) rmSync(patch.DSH_ACP_TEMP,{recursive:true,force:true,maxRetries:3});
}

// "codex sandbox -- <binary>" alone never exercises Codex shell selection.
// Supply one fixed exec_command over loopback and inspect the actual child.
async function selectedShell() {
  const cmd = `Write-Output ("SHELL=" + [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName)
python -c "import ctypes; print('RESTRICTED=',ctypes.windll.advapi32.IsTokenRestricted(ctypes.c_void_p(-4)))"`;
  let count = 0;
  const server = createServer((req,res)=>{
    req.resume();
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end();
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const emit = (type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
    const id = 'resp_'+(++count);
    emit('response.created',{response:{id,status:'in_progress'}});
    emit('response.output_item.done',{item:count===1
      ? {type:'function_call',id:'fc_probe',call_id:'call_probe',name:'exec_command',arguments:JSON.stringify({cmd,yield_time_ms:10000})}
      : {type:'message',id:'msg_probe',role:'assistant',content:[{type:'output_text',text:'done'}]}});
    emit('response.completed',{response:{id,status:'completed',output:[]}});
    res.end();
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  try {
    const url = 'http://127.0.0.1:'+server.address().port+'/v1';
    const config = ['windows.sandbox="unelevated"','analytics.enabled=false','model_provider="fixture"',
      'model_providers.fixture.name="offline"','model_providers.fixture.base_url="'+url+'"','model_providers.fixture.wire_api="responses"'];
    const run = promisify(execFile)(codexPath,['exec','--skip-git-repo-check','--ephemeral','--json','--ignore-user-config',
      '-m','gpt-5.4','-s','workspace-write','-C',work,...config.flatMap(s=>['-c',s]),'Offline shell fixture'],
      {cwd:work,env:{...env,HOME:home,USERPROFILE:home},windowsHide:true,timeout:60000});
    run.child.stdin.end();
    const {stdout} = await run;
    const item = stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line))
      .find(e=>e.type==='item.completed' && e.item.type==='command_execution')?.item;
    assert.equal(item?.exit_code,0,item?.aggregated_output || stdout);
    assert.match(item.aggregated_output,/^RESTRICTED= 1$/m);
    const path = /^SHELL=(.+)$/m.exec(item.aggregated_output)?.[1];
    assert.ok(path && isAbsolute(path) && /[\\/](?:pwsh|powershell)\.exe$/i.test(path) && existsSync(path),item.aggregated_output);
    return path;
  } finally {
    server.close();
  }
}
