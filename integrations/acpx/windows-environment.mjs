import { launchEnvironment } from '../collab-core/launch-environment.mjs';
import { existsSync, mkdtempSync, rmdirSync } from 'node:fs';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const pythonSupport = fileURLToPath(new URL('./windows-python/', import.meta.url));

// Called only inside the dedicated Codex ACP launcher. Keep the launcher
// command, cwd, CODEX_HOME, session key and approval policy unchanged.
export function windowsEnvironment(env, { exists = existsSync, allocate = mkdtempSync } = {}) {
  env = launchEnvironment(env, ['SystemRoot','WINDIR','LOCALAPPDATA','PYTHONPATH','CODEX_POWERSHELL_PATH'], 'win32');
  const system = env.SystemRoot || env.WINDIR;
  const shell = system && win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const patch = {};
  const explicit = env.CODEX_POWERSHELL_PATH;
  // The per-user WindowsApps execution alias can fail under a restricted
  // token. Keep a real, explicitly selected shell when available.
  if (explicit && win32.isAbsolute(explicit) && !/[\\/]WindowsApps[\\/]pwsh\.exe$/i.test(explicit) && exists(explicit))
    patch.CODEX_POWERSHELL_PATH = explicit;
  else if (shell && exists(shell)) patch.CODEX_POWERSHELL_PATH = shell;
  if (!env.LOCALAPPDATA) return patch;
  // Use the current Windows profile, never a shared or project-supplied TMP.
  const parent = win32.join(env.LOCALAPPDATA, 'Temp');
  if (!exists(parent)) return patch;
  const root = allocate(win32.join(parent, 'acp-turn-'));
  return { ...patch, TEMP: root, TMP: root, TMPDIR: root, DSH_ACP_TEMP: root,
    PYTHONPATH: [env.PYTHONPATH, pythonSupport].filter(Boolean).join(';') };
}

export function prepareWindowsEnvironment() {
  if (process.platform !== 'win32') return;
  const patch = windowsEnvironment(process.env);
  Object.assign(process.env, patch);
  if (patch.DSH_ACP_TEMP) process.once('exit', () => {
    // Never recurse into files created by a developer tool or a surviving child.
    try { rmdirSync(patch.DSH_ACP_TEMP); } catch { /* in use or non-empty */ }
  });
}
