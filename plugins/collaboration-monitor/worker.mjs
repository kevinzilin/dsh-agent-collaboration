import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';
import { readAPI } from './worker-api.mjs';
import { LIMITS, exact, fault, validateRead, validateRoots, decoder, frame, publicFailure } from './worker-protocol.mjs';

/** Only the executable entry owns stdio. Importing this module never starts a worker. */
export function serveMonitorWorker() {
  let reader, active = 0, lastId = 0;
  const exit = () => process.exit(0);
  const startup = setTimeout(exit, LIMITS.requestMs);
  process.stdin.on('end', exit); // Parent exit/pipe closure cannot leave an orphan.
  process.stdin.on('error', exit);
  process.stdout.on('error', exit);
  function send(value) {
    let bytes;
    try { bytes = frame(value, LIMITS.responseBytes); }
    catch { bytes = frame({ v: 1, id: value.id, result: publicFailure(fault('WORKER_LIMIT')) }, LIMITS.responseBytes); }
    if (process.stdout.writableLength + bytes.length > LIMITS.responseBytes) return exit();
    process.stdout.write(bytes);
  }
  const consume = decoder(LIMITS.initBytes, (message, size) => {
    if (!reader) {
      if (!exact(message, ['v', 'type', 'roots']) || message.v !== 1 || message.type !== 'init') throw fault();
      const roots = validateRoots(message.roots);
      // The shared reader applies this scope before pagination and on every direct read.
      reader = createCollaborationReader({
        root: roots.root,
        sourceBackend: 'dsh',
        canAccess: job => job.sourceBackend === 'dsh' && job.transport === 'acp' &&
          (job.backend === 'codex' || job.backend === 'antigravity'),
      });
      clearTimeout(startup);
      send({ v: 1, type: 'ready' });
      return;
    }
    if (size > LIMITS.requestBytes || !exact(message, ['v', 'id', 'endpoint', 'input']) || message.v !== 1 || !Number.isSafeInteger(message.id) || message.id <= lastId || active >= LIMITS.pending) throw fault();
    validateRead(message.endpoint, message.input);
    lastId = message.id;
    active++;
    const timer = setTimeout(exit, LIMITS.requestMs);
    readAPI(reader, message.endpoint, message.input).then(result => send({ v: 1, id: message.id, result })).finally(() => { clearTimeout(timer); active--; });
  });
  process.stdin.on('data', chunk => { try { consume(chunk); } catch { exit(); } });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) serveMonitorWorker();
