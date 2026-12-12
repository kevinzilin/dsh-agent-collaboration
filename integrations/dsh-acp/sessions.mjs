import { mkdir, open, readFile, rename, unlink, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { fault } from './errors.mjs';
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function canonical(path) {
  if (!isAbsolute(path ?? '')) throw fault('DSH_ACP_INVALID_INPUT', 'Absolute existing workspace required.');
  const result = await realpath(path);
  return process.platform === 'win32' ? result.toLowerCase() : result;
}
/** Fail-closed lock ownership lasts for the live native session, not merely one RPC.
 * Never auto-steal stale locks: manual reconciliation must first prove old process dead. */
export function createSessionStore(root) {
  if (!isAbsolute(root ?? '')) throw fault('DSH_ACP_CONFIG_REQUIRED', 'Absolute independent state root required.');
  const held = new Map();
  async function read(key) { try { return JSON.parse(await readFile(join(root, `${key}.json`), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  async function save(key, record) {
    await mkdir(root, { recursive: true });
    const temp = join(root, `${key}.${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, join(root, `${key}.json`));
  }
  async function acquire(key) {
    if (held.has(key)) return;
    await mkdir(root, { recursive: true });
    let handle;
    try { handle = await open(join(root, `${key}.lock`), 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw fault('DSH_ACP_SESSION_BUSY', 'Session is owned or needs stale-lock reconciliation; no takeover attempted.'); throw error; }
    const token = randomUUID();
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), token })); await handle.sync(); } finally { await handle.close(); }
    held.set(key, token);
  }
  async function release(key) {
    const token = held.get(key); if (!token) return;
    const lock = join(root, `${key}.lock`);
    const current = JSON.parse(await readFile(lock, 'utf8'));
    if (current.token !== token) throw fault('DSH_ACP_LOCK_MISMATCH', 'Lock identity changed.');
    await unlink(lock); held.delete(key);
  }
  return { read, save, acquire, release, async dispose(retain = new Set()) { for (const key of [...held.keys()]) if (!retain.has(key)) await release(key); } };
}
