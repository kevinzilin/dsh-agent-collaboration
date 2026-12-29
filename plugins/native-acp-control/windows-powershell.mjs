import { lstatSync, realpathSync, readlinkSync } from 'node:fs';
import { win32 } from 'node:path';

const pwsh7 = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const windowsPowerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
function storeAliases(localAppData) {
  if (typeof localAppData !== 'string' || !/^[A-Za-z]:\\[^\0]*$/.test(localAppData)) return [];
  const dir = win32.join(localAppData, 'Microsoft', 'WindowsApps');
  return [win32.join(dir, 'pwsh.exe'), win32.join(dir, 'Microsoft.PowerShell_8wekyb3d8bbwe', 'pwsh.exe')];
}

function nativePath(path) {
  const stat = lstatSync(path);
  try { return { stat, real: realpathSync.native(path) }; }
  catch (error) {
    // WindowsApps Store aliases are reparse points whose target intentionally
    // denies realpath() to a medium-integrity process. Keep the denial as an
    // observed fact; trustedPowerShell only accepts this exact alias when a
    // physical Microsoft.PowerShell installation is present below WindowsApps.
    if (error?.code === 'EACCES') return { stat, realpathDenied: true, link: (() => { try { return readlinkSync(path); } catch { return undefined; } })() };
    throw error;
  }
}

function hasPhysicalStorePowerShell(target) {
  try { return lstatSync(target).isFile(); }
  catch { return false; }
}

const storePowerShell = /^C:\\Program Files\\WindowsApps\\Microsoft\.PowerShell_[^\\]+\\pwsh\.exe$/i;
export function trustedPowerShell(path, localAppData, inspectPath = nativePath, physicalStoreCheck = hasPhysicalStorePowerShell) {
  if (typeof path !== 'string') return false;
  const executable = path.toLowerCase();
  const storeAlias = storeAliases(localAppData).some(file => file.toLowerCase() === executable);
  if (!storeAlias && ![pwsh7, windowsPowerShell].some(file => file.toLowerCase() === executable)) return false;

  for (let current = path; current !== win32.dirname(current); current = win32.dirname(current)) {
    const { stat, real, realpathDenied, link } = inspectPath(current);
    if (current === path && storeAlias) {
      // A file at the user-local alias path alone cannot establish Store provenance.
      const target = realpathDenied ? link : real;
      if (typeof target !== 'string' || !storePowerShell.test(target)) return false;
      if (realpathDenied && !physicalStoreCheck(target)) return false;
      continue;
    }
    if (stat.isSymbolicLink() || typeof real !== 'string' || real.toLowerCase() !== current.toLowerCase()) return false;
    if (current === path ? !stat.isFile() : !stat.isDirectory()) return false;
  }
  return true;
}

// Use the same trust rules before launch and again on the actual Host executor.
// Never search the caller's PATH or move a user-writable directory ahead of it.
export function selectPowerShell(localAppData, inspectPath, physicalStoreCheck) {
  for (const candidate of [pwsh7, ...storeAliases(localAppData), windowsPowerShell]) {
    try {
      if (trustedPowerShell(candidate, localAppData, inspectPath, physicalStoreCheck)) return candidate;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    }
  }
}
