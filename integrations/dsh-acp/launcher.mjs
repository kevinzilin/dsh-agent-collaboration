import { launchEnvironment, launchOverrides, systemKeys } from '../collab-core/launch-environment.mjs';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fault } from './errors.mjs';
import { selectPowerShell } from '../../plugins/native-acp-control/windows-powershell.mjs';

/** Only constructor-owned deployment configuration reaches child_process. No shell,
 * ambient provider credentials, DSH profile variables, or caller supplied argv. */
export function launchDsh(config, { platform = process.platform, findPowerShell = selectPowerShell } = {}) {
  if (!config || !isAbsolute(config.executable ?? '') || !Array.isArray(config.args) || config.args.some(x => typeof x !== 'string' || x.includes('\0'))) throw fault('DSH_ACP_CONFIG_REQUIRED', 'An explicit trusted ACP launch configuration is required.');
  const env = launchEnvironment(process.env, [...systemKeys, 'PATH', 'PATHEXT'], platform);
  const controlKeys = ['DSH_ACP_CONTROL_FD', 'DSH_ACP_ALLOWED_PERMISSION_MODES', 'DSH_ACP_PWSH_PATH'];
  for (const [key, value] of Object.entries(launchOverrides(config.env ?? {}, controlKeys, platform))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.toUpperCase() === 'DSH_ACP_TOOL_GUARD' || typeof value !== 'string' || value.includes('\0')) throw fault('DSH_ACP_CONFIG_INVALID', 'Invalid deployment environment.');
    env[key] = value;
  }
  if (config.control !== undefined) {
    if (!config.control || Object.keys(config.control).some(k => !['permissionModes', 'toolGuard'].includes(k)) || !Array.isArray(config.control.permissionModes) || !config.control.permissionModes.length || config.control.permissionModes.some(x => typeof x !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(x))) throw fault('DSH_ACP_CONFIG_INVALID', 'Explicit native permission modes required.');
    if (config.control.toolGuard !== undefined) {
      if (config.control.toolGuard !== 'codex') throw fault('DSH_ACP_CONFIG_INVALID', 'Unknown native tool guard.');
      env.DSH_ACP_TOOL_GUARD = config.control.toolGuard;
    }
    if (platform === 'win32') {
      const executable = findPowerShell(env.LOCALAPPDATA);
      if (!executable) throw Object.assign(fault('DSH_ACP_LAUNCH_FAILED', 'No trusted Windows PowerShell installation available for native ACP.'), { beforeLaunch: true });
      env.DSH_ACP_PWSH_PATH = executable;
    }
    env.DSH_ACP_CONTROL_FD = '3';
    env.DSH_ACP_ALLOWED_PERMISSION_MODES = JSON.stringify(config.control.permissionModes);
  } else if (env.DSH_ACP_CONTROL_FD !== undefined || env.DSH_ACP_ALLOWED_PERMISSION_MODES !== undefined) throw fault('DSH_ACP_CONFIG_INVALID', 'Permission control requires the private launch channel.');
  const child = spawn(config.executable, config.args, { env, cwd: config.cwd, shell: false, windowsHide: true, stdio: config.control ? ['pipe', 'pipe', 'pipe', platform === 'win32' ? 'overlapped' : 'pipe'] : ['pipe', 'pipe', 'pipe'] });
  // Count, but never retain raw stderr: it may contain credentials or thoughts.
  let stderrBytes = 0;
  child.stderr.on('data', chunk => { stderrBytes = Math.min(1024 * 1024, stderrBytes + chunk.length); });
  return { child, diagnostics: () => ({ stderrObserved: stderrBytes > 0 }), async dispose() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve, reject) => {
      let hardTimer;
      const timer = setTimeout(() => { child.kill(); hardTimer = setTimeout(() => reject(fault('DSH_ACP_CLEANUP_UNKNOWN', 'ACP process exit was not confirmed.')), 5000); }, 5000);
      child.once('exit', () => { clearTimeout(timer); clearTimeout(hardTimer); resolve(); });
      child.stdin.end();
    });
  } };
}
