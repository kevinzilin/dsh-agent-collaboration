import { lstatSync, realpathSync, readlinkSync } from 'node:fs';
import { win32 } from 'node:path';

function systemPath(root, suffix, pattern) {
  return typeof root === 'string' && pattern.test(root) && win32.normalize(root) === root ? win32.join(root, suffix) : undefined;
}
const localRoot = /^[a-z]:\\[^/:*?"<>|\x00-\x1f]+$/i;
const programFilesRoot = /^[a-z]:\\Program Files$/i;
const windowsRoot = /^[a-z]:\\Windows$/i;
function installations(localAppData, { ProgramFiles = 'C:\\Program Files', SystemRoot, WINDIR = 'C:\\Windows' }) {
  const dir = systemPath(localAppData, 'Microsoft\\WindowsApps', localRoot);
  return { pwsh7: systemPath(ProgramFiles, 'PowerShell\\7\\pwsh.exe', programFilesRoot), store: systemPath(ProgramFiles, 'WindowsApps', programFilesRoot),
    aliases: dir ? [win32.join(dir, 'pwsh.exe'), win32.join(dir, 'Microsoft.PowerShell_8wekyb3d8bbwe', 'pwsh.exe')] : [],
    legacy: systemPath(SystemRoot ?? WINDIR, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe', windowsRoot) };
}

function nativePath(path) {
  const stat = lstatSync(path);
  try { return { stat, real: realpathSync.native(path) }; }
  catch (error) {
    // Store aliases can deny realpath. Require the link and physical installation below.
    if (error?.code === 'EACCES') return { stat, realpathDenied: true, link: (() => { try { return readlinkSync(path); } catch { return undefined; } })() };
    throw error;
  }
}

function hasPhysicalStorePowerShell(target) {
  try { return lstatSync(target).isFile(); }
  catch { return false; }
}

const storePowerShell = /^\\Microsoft\.PowerShell_[^\\/]+\\pwsh\.exe$/i;
export function trustedPowerShell(path, localAppData, inspectPath = nativePath, physicalStoreCheck = hasPhysicalStorePowerShell, env = process.env) {
  if (typeof path !== 'string') return false;
  const { pwsh7, store, aliases, legacy } = installations(localAppData, env);
  const executable = path.toLowerCase();
  const storeAlias = aliases.some(file => file.toLowerCase() === executable);
  if (!storeAlias && ![pwsh7, legacy].some(file => file?.toLowerCase() === executable)) return false;

  for (let current = path; current !== win32.dirname(current); current = win32.dirname(current)) {
    const { stat, real, realpathDenied, link } = inspectPath(current);
    if (current === path && storeAlias) {
      // A file at the user-local alias path alone cannot establish Store provenance.
      const target = realpathDenied ? link : real;
      if (!store || typeof target !== 'string' || target.slice(0, store.length).toLowerCase() !== store.toLowerCase() || !storePowerShell.test(target.slice(store.length))) return false;
      if (realpathDenied && !physicalStoreCheck(target)) return false;
      continue;
    }
    if (stat.isSymbolicLink() || typeof real !== 'string' || real.toLowerCase() !== current.toLowerCase()) return false;
    if (current === path ? !stat.isFile() : !stat.isDirectory()) return false;
  }
  return true;
}

// Launch and Host verification share the same pinned candidates, never PATH.
export function selectPowerShell(localAppData, inspectPath, physicalStoreCheck, env = process.env) {
  const { pwsh7, aliases, legacy } = installations(localAppData, env);
  for (const candidate of [pwsh7, ...aliases, legacy]) {
    try {
      if (trustedPowerShell(candidate, localAppData, inspectPath, physicalStoreCheck, env)) return candidate;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    }
  }
}
