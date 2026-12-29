import { launchEnvironment } from '../../integrations/collab-core/launch-environment.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LIMITS, exact, fault, validateRead, validateRoots, frame, decoder, publicFailure } from './worker-protocol.mjs';

/** Deliberately excludes PATH, NODE_OPTIONS, profile/model/API credentials and loader hooks. */
export function workerEnvironment(source = process.env) {
  const env = launchEnvironment(source, ['SystemRoot', 'WINDIR']);
  for (const key of Object.keys(env)) if (typeof env[key] !== 'string') delete env[key];
  return { ...env, ELECTRON_RUN_AS_NODE: '1' };
}
/** Options are trusted local test dependencies, never plugin config or wire fields. */
export function createMonitorWorker(roots, { spawnWorker = spawn, limits = LIMITS } = {}) {
  roots = validateRoots(roots);
  // Encode and bound configuration before a process can exist (UTF-8 bytes,
  // not root string length). A failed launch setup must never synthesize close.
  const initFrame = frame({ v: 1, type: 'init', roots }, limits.initBytes);
  let child, closed = false, ready = false, nextId = 0, stopPromise, closePromise, closeResolve;
  const pending = new Map();
  const rejectPending = code => { for (const item of pending.values()) { clearTimeout(item.timer); item.resolve(publicFailure(fault(code))); } pending.clear(); };
  function stop(code = 'WORKER_CLOSED') {
    closed = true; rejectPending(code);
    if (stopPromise) return stopPromise;
    if (!child) return stopPromise = Promise.resolve();
    stopPromise = new Promise((resolve, reject) => {
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, limits.stopMs);
      const deadline = setTimeout(() => reject(fault('WORKER_DISCONNECTED')), limits.stopMs + limits.killMs);
      closePromise.then(() => { clearTimeout(killTimer); clearTimeout(deadline); resolve(); });
      try { child.stdin.end(); } catch { try { child.kill('SIGKILL'); } catch {} }
    });
    // The lifecycle disposer still returns this rejection; avoid an unhandled error
    // when a transport failure initiates shutdown before Cordis disposal.
    stopPromise.catch(() => {});
    return stopPromise;
  }
  function broken(code) { void stop(code); }
  function start() {
    if (child || closed) return;
    closePromise = new Promise(resolve => { closeResolve = resolve; });
    try {
      child = spawnWorker(process.execPath, [fileURLToPath(new URL('./worker.mjs', import.meta.url))], { env: workerEnvironment(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false, detached: false });
      child.once('close', () => { closeResolve(); broken('WORKER_DISCONNECTED'); });
      child.once('error', () => broken('WORKER_DISCONNECTED'));
      child.stdin.on('error', () => broken('WORKER_DISCONNECTED'));
      child.stdout.on('error', () => broken('WORKER_DISCONNECTED'));
      child.stdout.on('end', () => { if (!closed) broken('WORKER_DISCONNECTED'); });
      const consume = decoder(limits.responseBytes, message => {
        if (closed) return;
        if (exact(message, ['v', 'type']) && message.v === 1 && message.type === 'ready' && !ready) { ready = true; return; }
        if (!ready || !exact(message, ['v', 'id', 'result']) || message.v !== 1 || !Number.isSafeInteger(message.id) || !pending.has(message.id)) throw fault('WORKER_PROTOCOL');
        const result = message.result;
        if (!(result?.ok === true && exact(result, ['ok', 'value']) && Object.hasOwn(result, 'value')) && !(result?.ok === false && exact(result, ['ok', 'error']) && exact(result.error, ['code', 'message', 'details']) && typeof result.error.code === 'string' && /^monitor\/[a-z-]+$/.test(result.error.code) && typeof result.error.message === 'string')) throw fault('WORKER_PROTOCOL');
        const item = pending.get(message.id); pending.delete(message.id); clearTimeout(item.timer); item.resolve(result);
      });
      child.stdout.on('data', chunk => { try { consume(chunk); } catch (error) { broken(error.code ?? 'WORKER_PROTOCOL'); } });
      child.stdin.write(initFrame);
    } catch {
      if (!child) closeResolve();
      broken('WORKER_DISCONNECTED');
    }
  }
  return {
    async request(endpoint, input) {
      let payload;
      try { payload = validateRead(endpoint, input); } catch (error) { return publicFailure(error); }
      if (closed) return publicFailure(fault('WORKER_CLOSED'));
      if (pending.size >= limits.pending) return publicFailure(fault('WORKER_LIMIT'));
      start();
      if (closed) return publicFailure(fault('WORKER_DISCONNECTED'));
      const id = ++nextId;
      let bytes;
      try { bytes = frame({ v: 1, id, endpoint, input: payload }, limits.requestBytes); } catch (error) { return publicFailure(error); }
      return new Promise(resolve => {
        const timer = setTimeout(() => broken('WORKER_TIMEOUT'), limits.requestMs);
        pending.set(id, { resolve, timer });
        try { child.stdin.write(bytes); } catch { broken('WORKER_DISCONNECTED'); }
      });
    },
    dispose: () => stop(),
  };
}
