import { randomBytes } from 'node:crypto';
import { trustedPowerShell } from './windows-powershell.mjs';

const failed = () => ({ status: 'runtime-error', code: 'WORKSPACE_PROBE_FAILED' });
const unknown = () => ({ status: 'unknown', code: 'WORKSPACE_PROBE_UNKNOWN' });
const timeoutMs = 10000;
const stdoutMaxBytes = 256;
const preamble = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
function systemPowerShell(path, root, inspectPath, localAppData, physicalStoreCheck) {
  if (typeof path !== 'string' || !/^[A-Za-z]:\\/.test(root)) return false;
  if (path.toLowerCase().startsWith((root.endsWith('\\') ? root : root + '\\').toLowerCase())) return false;
  return trustedPowerShell(path, localAppData, inspectPath, physicalStoreCheck);
}

async function trustedShell(ctx, signal, root, inspectPath, localAppData, physicalStoreCheck) {
  const shell = ctx.getShell?.();
  if (!['resolve', 'execute', 'argv'].every(key => typeof shell?.[key] === 'function')) return;
  const executable = shell.program?.executable;
  if (shell.program?.dialect !== 'pwsh' || !['read-only', 'workspace-write'].includes(shell.sandboxMode) ||
      !systemPowerShell(executable, root, inspectPath, localAppData, physicalStoreCheck)) return;
  const sandbox = shell.ctx?.sandbox ?? ctx.sandbox;
  if (typeof sandbox?.describe === 'function') {
    const description = await sandbox.describe(signal);
    if (description?.runner !== 'windows-acl' || description.enforcement !== 'partial') return;
  }
  return { shell, executable };
}

function preparationFailure(error, root) {
  const cause = error?.cause;
  const detail = `SetNamedSecurityInfoW failed (Win32 5): grantWrite(${root})`;
  if (error?.code === 'SANDBOX_PREPARATION_FAILED' && error.name === 'SandboxPreparationError' &&
      cause?.code === 'WIN32_ERROR' && cause.api === 'SetNamedSecurityInfoW' && cause.win32Code === 5 &&
      cause.message === detail && typeof error.message === 'string' &&
      error.message.startsWith(`sandbox-local: windows-acl workspace grant failed: Win32Error: ${detail}. The command did not run;`)) {
    return { status: 'permission-blocked', code: 'WINDOWS_WORKSPACE_GRANT_DENIED' };
  }
  return ['SANDBOX_PREPARATION_FAILED', 'SANDBOX_UNAVAILABLE', 'SANDBOX_INVALID_TEMP_ROOT', 'SANDBOX_INVALID_ROOT'].includes(error?.code) ? failed() : unknown();
}

function classify(result, marker, spec) {
  if (result?.timedOut !== false || result.aborted !== false || result.signal !== null ||
      result.timeoutMs !== spec.timeoutMs || !Number.isSafeInteger(result.exitCode)) return unknown();
  const facts = result.sandbox;
  if (facts?.mode !== 'workspace-write' || facts.enforcement !== 'partial' ||
      typeof facts.denied !== 'boolean' || (facts.runnerFailed !== undefined && facts.runnerFailed !== false)) return unknown();
  if (result.exitCode !== 0 || facts.denied) return failed();
  if (![result.stdout, result.stderr].every(output => output?.truncated === false && output.spillPath === undefined) ||
      result.stderr.text !== '' || ![`${marker}\r\n`, `${marker}\n`].includes(result.stdout.text)) return unknown();
  return { status: 'healthy' };
}

/** Host-only dependencies; none of these options come from the control frame. */
export async function probeWorkspace({ ctx, root, sessionId, signal, verify, inspectPath, localAppData = process.env.LOCALAPPDATA, physicalStoreCheck }) {
  const deadline = new AbortController();
  const stop = AbortSignal.any([signal, deadline.signal]);
  let handle;
  const terminate = () => { try { handle?.kill(); } catch { /* unconfirmed termination stays unknown */ } };
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  // Bound even a stuck provider; also kill handles published after cancellation.
  let cancel;
  const cancelled = new Promise(resolve => { cancel = () => { terminate(); resolve(unknown()); }; });
  stop.addEventListener('abort', cancel, { once: true });
  async function run() {
    stop.throwIfAborted();
    const trusted = await trustedShell(ctx, stop, root, inspectPath, localAppData, physicalStoreCheck);
    if (!trusted) return failed();
    const { shell, executable } = trusted;
    const policy = await verify();
    stop.throwIfAborted();
    const marker = `dsh-${randomBytes(16).toString('hex')}`;
    const command = `'${marker}'`;
    const spec = shell.resolve({ command, workdir: root, timeoutMs, onExpiry: 'kill', stdoutMaxBytes, signal: stop, sandboxPolicy: policy });
    if (spec?.sandboxPolicy !== policy || policy.mode !== 'workspace-write' || policy.sessionId !== sessionId || policy.workspaceRoot !== root ||
        spec.workdir !== root || spec.command !== command || spec.signal !== stop || spec.onExpiry !== 'kill' ||
        !Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs < 1 || spec.timeoutMs > timeoutMs ||
        spec.stdoutMaxBytes !== stdoutMaxBytes || spec.env !== undefined || spec.dshEnv !== undefined || spec.stdin !== undefined) return failed();
    const argv = [executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', preamble + command];
    const resolved = shell.argv(spec);
    if (!Array.isArray(resolved) || resolved.length !== argv.length || !argv.every((value, i) => resolved[i] === value)) return failed();
    stop.throwIfAborted();
    try { handle = await shell.execute(spec); }
    catch (error) { return stop.aborted ? unknown() : preparationFailure(error, root); }
    if (stop.aborted) { terminate(); return unknown(); }
    try {
      const result = await handle.result();
      if (stop.aborted) return unknown();
      return classify(result, marker, spec);
    } catch { terminate(); return unknown(); }
  }
  try { return await Promise.race([run(), cancelled]); }
  finally { clearTimeout(timer); stop.removeEventListener('abort', cancel); }
}
