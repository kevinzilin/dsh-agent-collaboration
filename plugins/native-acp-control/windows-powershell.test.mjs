import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 } from 'node:path';
import { selectPowerShell, trustedPowerShell } from './windows-powershell.mjs';

const local = 'C:\\Users\\fixture\\AppData\\Local';
const env = { ProgramFiles: 'E:\\Program Files', SystemRoot: 'D:\\Windows' };
const system = 'E:\\Program Files\\PowerShell\\7\\pwsh.exe';
const legacy = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const alias = win32.join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe');
const store = 'E:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe\\pwsh.exe';

function installed(...files) {
  return path => {
    const file = path.endsWith('.exe');
    if (file && !files.includes(path)) throw Object.assign(Error('absent'), { code: 'ENOENT' });
    const stat = { isFile: () => file, isDirectory: () => !file, isSymbolicLink: () => path === alias };
    return path === alias ? { stat, realpathDenied: true, link: store } : { stat, real: path };
  };
}

test('native ACP verifies non-C system roots and Store targets independently of PATH', () => {
  const bundled = 'D:\\toolchain\\powershell\\pwsh.exe';
  assert.equal(selectPowerShell(local, installed(system, alias, legacy, bundled), undefined, env), system);
  assert.equal(trustedPowerShell(bundled, local, installed(bundled), undefined, env), false);
  const storeOnly = installed(alias, legacy, bundled);
  assert.equal(selectPowerShell(local, storeOnly, target => target === store, env), alias);
  assert.equal(selectPowerShell(local, storeOnly, () => false, env), legacy);
  assert.equal(selectPowerShell(local, storeOnly, () => true, { SystemRoot: env.SystemRoot }), legacy);
  assert.equal(selectPowerShell(undefined, installed(legacy, bundled), undefined, { WINDIR: env.SystemRoot }), legacy);
  assert.equal(selectPowerShell(local, installed(bundled), undefined, env), undefined);
});

test('reject invalid system roots before inspecting any executable', () => {
  for (const root of ['D:relative', '\\\\host\\share', 'D:\\temp\\..\\Windows', 'E:\\temp\\..\\Program Files', 'D:\\', 'D:\\evil']) {
    assert.equal(selectPowerShell(undefined, assert.fail, undefined, { SystemRoot: root, ProgramFiles: root }), undefined);
  }
});

test('a substituted parent directory never supplies the pinned executor', () => {
  const inspect = installed(system, legacy);
  const linked = path => path === win32.dirname(system)
    ? { real: 'D:\\redirected', stat: { isSymbolicLink: () => true } } : inspect(path);
  assert.equal(selectPowerShell(local, linked, undefined, env), legacy);
});
