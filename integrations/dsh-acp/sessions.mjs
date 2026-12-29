import { mkdir, open, readFile, rename, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireOwnerLock } from '../collab-core/owner-lock.mjs';
import { fault } from './errors.mjs';
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function canonical(path) {
  if (!isAbsolute(path ?? '')) throw fault('DSH_ACP_INVALID_INPUT', 'Absolute existing workspace required.');
  const result = await realpath(path);
  return process.platform === 'win32' ? result.toLowerCase() : result;
}
/** Fail-closed lock ownership lasts for the live native session, not merely one RPC.
 * A lock is reclaimed only when its recorded host is this host AND its recorded
 * pid provably no longer exists; the dead lock is archived, never deleted, so
 * an operator can still inspect it. Any other ownership (another host, a live
 * pid, unreadable or malformed content) still fails closed without takeover. */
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
    try { held.set(key, await acquireOwnerLock(join(root, `${key}.lock`))); }
    catch (error) {
      if (error.code === 'EEXIST') throw fault('DSH_ACP_SESSION_BUSY', 'Session is owned or requires lock reconciliation.');
      throw error;
    }
  }
  async function release(key) {
    const lock = held.get(key); if (!lock) return;
    try { await lock.release(); held.delete(key); }
    catch (error) {
      if (error.code === 'LOCK_MISMATCH') throw fault('DSH_ACP_LOCK_MISMATCH', 'Lock identity changed.');
      throw error;
    }
  }
  async function fence(key) {
    if (key !== undefined) return held.get(key)?.fence();
    const results = await Promise.allSettled([...held.values()].map(lock => lock.fence()));
    if (results.some(r => r.status === 'rejected')) throw fault('DSH_ACP_CLEANUP_UNKNOWN', 'Could not fence all session locks.');
  }
  return { read, save, acquire, release, fence, async dispose(retain = new Set()) {
    const results = await Promise.allSettled([...held.keys()].map(key => retain.has(key) ? fence(key) : release(key)));
    const failed = results.find(r => r.status === 'rejected'); if (failed) throw failed.reason;
  } };
}
