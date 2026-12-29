import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const mismatch = () => Object.assign(new Error('Lock identity changed; manual reconciliation required.'), { code: 'LOCK_MISMATCH' });
const sameFile = (a, b) => a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
const noFollow = constants.O_NOFOLLOW ?? 0;

async function inspect(path) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size > 1024n) throw mismatch();
  const file = await open(path, constants.O_RDONLY | noFollow);
  try {
    const stat = await file.stat({ bigint: true });
    if (!sameFile(before, stat) || before.size !== stat.size) throw mismatch();
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (BigInt(bytesRead) !== stat.size) throw mismatch();
    const text = bytes.toString('utf8', 0, bytesRead);
    return { stat, text, owner: JSON.parse(text) };
  } finally { await file.close(); }
}

async function archiveDeadOwner(path) {
  try {
    const { owner, stat, text } = await inspect(path);
    // No inference from age, hostless legacy records, torn writes or uncertain
    // cleanup. PID reuse merely blocks recovery. Only ESRCH proves local death.
    if (stat.nlink !== 1n || !owner || owner.host !== hostname() || !Number.isInteger(owner.pid) ||
        owner.pid < 1 || owner.pid > 0x7fffffff || typeof owner.token !== 'string' || !uuid.test(owner.token) ||
        Object.keys(owner).some(k => !['pid', 'host', 'token'].includes(k))) return false;
    try { process.kill(owner.pid, 0); return false; }
    catch (error) { if (error.code !== 'ESRCH') return false; }

    // A normal release and process exit can race the first inspection. Never
    // add a stale hard link to the successor that acquired the same path.
    const dead = await inspect(path);
    if (!sameFile(stat, dead.stat) || dead.stat.nlink !== 1n || dead.text !== text) return false;

    // The permanent archive doubles as a per-generation exclusive claim: only
    // ONE contender can link to this exact name. A late observer cannot rename
    // away the winner's new lock. A crash before unlink leaves two links and
    // requires reconciliation rather than admitting a second writer.
    const archive = `${path}.stale-${owner.token}-${owner.pid}`;
    await link(path, archive);
    const [claim, current] = await Promise.all([inspect(archive), inspect(path)]);
    if (!sameFile(stat, claim.stat) || !sameFile(stat, current.stat) || current.stat.nlink !== 2n ||
        claim.text !== text || current.text !== text) return false;
    await unlink(path);
    return true;
  } catch { return false; }
}

/** One local writer per absolute path. The caller creates its trusted root.
 * Only reclaim a proved-dead generation; EEXIST always means do not proceed. */
export async function acquireOwnerLock(path) {
  if (!isAbsolute(path)) throw new TypeError('Absolute lock path required.');
  const owner = { pid: process.pid, host: hostname(), token: randomUUID() };
  let file;
  try { file = await open(path, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST' || !await archiveDeadOwner(path)) throw error;
    file = await open(path, 'wx', 0o600);
  }
  let identity;
  try {
    await file.writeFile(JSON.stringify(owner)); await file.sync();
    identity = await file.stat({ bigint: true });
  } finally { await file.close(); }
  let released = false, fenced = false;
  async function verify() {
    const current = await inspect(path).catch(() => { throw mismatch(); });
    if (!sameFile(identity, current.stat) || current.text !== JSON.stringify(owner)) throw mismatch();
  }
  return {
    async release() {
      if (released) return;
      if (fenced) throw mismatch();
      await verify(); await unlink(path); released = true;
    },
    async fence() {
      if (fenced) return;
      if (released) throw mismatch();
      await verify();
      const fd = await open(path, constants.O_RDWR | noFollow);
      try {
        const stat = await fd.stat({ bigint: true });
        if (!sameFile(identity, stat) || stat.nlink !== 1n) throw mismatch();
        // A torn marker is deliberately unreadable, hence never reclaimable.
        await fd.truncate(0); await fd.writeFile(JSON.stringify({ ...owner, fenced: true }));
        await fd.sync(); fenced = true;
      } finally { await fd.close(); }
    },
  };
}
