import childProcess from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

function run(file, args, timeout) {
  return new Promise((resolve, reject) => childProcess.execFile(file, args, { windowsHide: true, timeout },
    (error, stdout) => error ? reject(error) : resolve(stdout)));
}

function signal(pid, value = 0) {
  try { return process.kill(pid, value); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// ParentProcessId survives parent exit. Keep earlier links if an intermediate exits.
async function snapshot(known, started, timeout, target) {
  const script = `
    $ErrorActionPreference = 'Stop'
    Get-CimInstance Win32_Process ${target ? `-Filter "ProcessId=${target}"` : ''} -Property ProcessId,ParentProcessId,CreationDate |
      ForEach-Object {
        if ($_.CreationDate -and ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -ge ${started}) {
          "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)"
        }
      }`;
  const stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeout);
  const links = stdout.trim().split(/\r?\n/).map(line => line.split(' '));
  const current = new Map(links.map(([id, , created]) => [+id, created]));
  for (const [parent, birth] of known) {
    if (current.has(parent) && birth && current.get(parent) !== birth) continue;
    for (const [id, ppid, created] of links) if (+ppid === parent && !known.has(+id)) known.set(+id, created);
  }
  return current;
}

async function taskkill(pid, timeout) {
  try { await run('taskkill', ['/PID', String(pid), '/T', '/F'], timeout); }
  catch (error) { if (error.code !== 128) throw error; } // Verify identity and exit below.
}

export async function spawnOwned({
  argv, cwd, env, graceMs = 2000, killGraceMs = 3000,
  platform = process.platform, onDiagnostic = () => {},
} = {}) {
  const windows = platform === 'win32';
  const started = Date.now();
  let child;
  try {
    if (!Array.isArray(argv) || !argv.length) throw new TypeError('Expected non-empty argv');
    child = childProcess.spawn(argv[0], argv.slice(1), {
      cwd, env, stdio: 'pipe', detached: !windows, windowsHide: true,
    });
    await once(child, 'spawn');
  } catch (cause) {
    throw Object.assign(new Error('Agent startup failed', { cause }), { code: 'AGENT_STARTUP_FAILED' });
  }

  const { pid, stdin, stderr } = child;
  let running = true, retirement;
  stderr.once('data', () => onDiagnostic({ stderrSeen: true }));
  stdin.on('error', error => onDiagnostic({ stdinError: error.code }));
  const exited = new Promise(resolve => child.once('exit', (exitCode, signal) => {
    running = false;
    resolve({ exitCode, signal });
  }));
  async function waitRoot(ms) {
    if (!running || ms <= 0) return;
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, ms); });
    await Promise.race([exited, timeout]);
    clearTimeout(timer);
  }

  async function cleanup() {
    const known = new Map([[pid, null]]);
    let firstError;
    async function attempt(action) {
      try { return await action(); } catch (error) { firstError ??= error; }
    }
    if (windows && running) await attempt(() => snapshot(known, started, killGraceMs));
    if (stdin.writable) await attempt(() => stdin.end());
    if (!windows) {
      await waitRoot(graceMs / 2);
      if (running) await attempt(() => signal(-pid, 'SIGTERM'));
    }
    await waitRoot(windows ? graceMs : graceMs / 2);

    const deadline = performance.now() + killGraceMs;
    function remaining() {
      const ms = Math.ceil(deadline - performance.now());
      if (ms <= 0) throw new Error('Process tree exit timed out');
      return ms;
    }
    let forced = running;
    if (windows) {
      if (running) await attempt(() => taskkill(pid, remaining()));
      if (!running && (await attempt(() => signal(pid))) !== false) firstError ??= new Error('Root PID was reused');
      else await attempt(() => snapshot(known, started, remaining()));
      known.delete(pid);
      const alive = async (id, created) => signal(id) && (await snapshot([], started, remaining(), id)).get(id) === created;
      for (const [id, created] of known) await attempt(async () => {
        if (!await alive(id, created)) return;
        forced = true;
        await taskkill(id, remaining());
      });
      for (const [id, created] of known) await attempt(async () => {
        while (await alive(id, created)) await delay(Math.min(20, remaining()));
      });
    } else forced = await attempt(() => signal(-pid, 'SIGKILL'));
    await attempt(async () => {
      if (running) await waitRoot(remaining());
      while (running || (!windows && signal(-pid))) await delay(Math.min(20, remaining()));
    });
    if (firstError) throw firstError;
    return { rootExited: true, descendantsExited: true, ...await exited, forced };
  }

  const retire = () => retirement ??= cleanup().catch(cause => {
    throw Object.assign(new Error('Process tree cleanup failed', { cause }), { code: 'CLEANUP_FAILED' });
  });
  return { child, pid, exited, isRunning: () => running, retire };
}
