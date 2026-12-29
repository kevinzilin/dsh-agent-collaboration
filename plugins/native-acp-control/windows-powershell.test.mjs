import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 } from 'node:path';
import { selectPowerShell, trustedPowerShell } from './windows-powershell.mjs';

const local = 'C:\\Users\\fixture\\AppData\\Local';
const system = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const legacy = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const alias = win32.join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe');
const store = 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe\\pwsh.exe';

function installed(...files) {
  return path => {
    const file = path.endsWith('.exe');
    if (file && !files.includes(path)) throw Object.assign(Error('absent'), { code: 'ENOENT' });
    const stat = { isFile: () => file, isDirectory: () => !file, isSymbolicLink: () => path === alias };
    return path === alias ? { stat, realpathDenied: true, link: store } : { stat, real: path };
  };
}

test('native ACP chooses a verified PowerShell independently of PATH and uses the probe trust rules', () => {
  const bundled = 'D:\\toolchain\\powershell\\pwsh.exe';
  const inspect = installed(system, alias, legacy, bundled);
  assert.equal(selectPowerShell(local, inspect), system);
  assert.equal(trustedPowerShell(bundled, local, inspect), false);
  const storeOnly = installed(alias, legacy, bundled);
  assert.equal(selectPowerShell(local, storeOnly, target => target === store), alias);
  assert.equal(selectPowerShell(local, storeOnly, () => false), legacy);
  assert.equal(selectPowerShell(undefined, installed(legacy, bundled)), legacy);
  assert.equal(selectPowerShell(local, installed(bundled)), undefined);
});

test('a substituted parent directory never supplies the pinned executor', () => {
  const inspect = installed(system, legacy);
  const linked = path => path === win32.dirname(system)
    ? { real: 'D:\\redirected', stat: { isSymbolicLink: () => true } } : inspect(path);
  assert.equal(selectPowerShell(local, linked), legacy);
});
