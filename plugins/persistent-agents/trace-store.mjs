import { mkdir, readFile, writeFile, rename, unlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const ROOT = join(homedir(), '.acpx', 'external-traces');
const MAX_BYTES = 2 * 1024 * 1024;
function filename(a, root) {
  if (!['codex', 'antigravity'].includes(a.backend) || !a.cwd || !/^[\w-]{1,64}$/.test(a.session)) throw new Error('Invalid trace scope');
  const key = createHash('sha256').update([a.backend, resolve(a.cwd).toLowerCase(), a.session].join('\n')).digest('hex');
  return join(root, key + '.json');
}
// Retain only the latest turn per exact scope, including a failed turn. Atomic
// replacement prevents partial reads. No raw RPC, credentials or config here.
export async function saveTrace(a, value, root = ROOT) {
  const target = filename(a, root);
  if (!value?.trace) return false;
  const payload = JSON.stringify({ schema: 'external-trace/1', backend: a.backend, cwd: resolve(a.cwd), session: a.session,
    savedAt: new Date().toISOString(), traceAvailable: Boolean(value.traceAvailable), trace: value.trace, summary: value.summary ?? null });
  if (Buffer.byteLength(payload) > MAX_BYTES) throw new Error('TRACE_STORE_LIMIT');
  await mkdir(root, { recursive: true });
  const tmp = target + '.' + randomUUID() + '.tmp';
  try { await writeFile(tmp, payload, { flag: 'wx', mode: 0o600 }); await rename(tmp, target); }
  finally { await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  return true;
}
export async function readTrace(a, root = ROOT) {
  const target = filename(a, root);
  try {
    if ((await stat(target)).size > MAX_BYTES) throw new Error('TRACE_STORE_LIMIT');
    const row = JSON.parse(await readFile(target, 'utf8'));
    if (row.schema !== 'external-trace/1' || row.backend !== a.backend || row.session !== a.session || resolve(row.cwd).toLowerCase() !== resolve(a.cwd).toLowerCase()) throw new Error('TRACE_SCOPE_MISMATCH');
    const limit = a.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be 1..100');
    const events = Array.isArray(row.trace) ? row.trace : (row.trace?.events ?? []);
    return { ok: true, ...row, trace: a.action === 'summary' ? null : { events: events.slice(-limit), returnedEvents: Math.min(limit, events.length), hasMore: events.length > limit } };
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, traceAvailable: false, trace: null, summary: null, note: 'No locally captured turn for this exact scope; legacy history is not a trace.' };
    throw e;
  }
}
