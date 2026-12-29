import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireOwnerLock } from '../collab-core/owner-lock.mjs';

const windows = process.platform === 'win32';
const big = { bigint: true };
const identity = st => `${st.dev}:${st.ino}:${st.birthtimeNs}`;
const normalize = path => windows ? resolve(path).toLowerCase() : resolve(path);
const flights = new Map();
const codes = {
  healthy: undefined,
  'permission-blocked': 'WINDOWS_WORKSPACE_GRANT_DENIED',
  'runtime-error': 'WORKSPACE_PROBE_FAILED',
  unknown: 'WORKSPACE_PROBE_UNKNOWN',
};
const unavailable = () => Object.assign(new Error('Workspace health storage is unavailable, busy or invalid.'),
  { code: 'WORKSPACE_HEALTH_STORE_UNAVAILABLE' });

function resultOf(value) {
  const { status, code } = value ?? {};
  if (typeof status !== 'string' || !Object.hasOwn(value, 'status') || !Object.hasOwn(codes, status) ||
      (code !== undefined && code !== codes[status])) throw unavailable();
  return code === undefined ? { status } : { status, code };
}

// Canonical, bounded and scope-bound. Detect accidental corruption, including a
// well-formed status edit; like the grants ledger this trusts the private account.
function encode(key, result, checkedAt) {
  const record = { schemaVersion: 1, key, ...result, checkedAt };
  const sha256 = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  return Buffer.from(JSON.stringify({ ...record, sha256 }) + '\n');
}

function decode(key, bytes) {
  const row = JSON.parse(bytes.toString('utf8'));
  const result = resultOf(row), { checkedAt } = row;
  if (typeof checkedAt !== 'string' || new Date(checkedAt).toISOString() !== checkedAt ||
      !bytes.equals(encode(key, result, checkedAt))) throw unavailable();
  return { ...result, checkedAt, cached: true };
}

async function stat(path) {
  try { return await lstat(path, big); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function privateEntry(st) {
  if (!st.ino || (!windows && (st.uid !== BigInt(process.getuid()) || (st.mode & 0o077n)))) throw unavailable();
  return identity(st);
}

// No recursive mkdir through an unchecked ancestor (including Windows junctions).
async function directory(root, create = false) {
  let path = parse(root).root, st;
  for (const part of root.slice(path.length).split(sep)) {
    const parent = path;
    path = join(path, part);
    st = await stat(path);
    if (!st) {
      // Some Windows hosts report directory junctions as ordinary directories.
      // Verify the existing prefix even when its child does not exist yet.
      if (normalize(await realpath(parent)) !== normalize(parent)) throw unavailable();
      if (!create) return;
      try { await mkdir(path, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      st = await lstat(path, big);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw unavailable();
  }
  if (normalize(await realpath(root)) !== normalize(root)) throw unavailable();
  return privateEntry(st);
}

async function regular(path) {
  const st = await stat(path);
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1n || st.size > 1024n) throw unavailable();
  if (windows) {
    try { if (normalize(await realpath(path)) !== normalize(path)) throw unavailable(); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
  }
  return privateEntry(st);
}

async function readRecord({ root, key, path, dir }) {
  const id = await regular(path);
  if (!id) return;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat(big);
    if (privateEntry(st) !== id || st.nlink !== 1n || st.size > 1024n) throw unavailable();
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (BigInt(bytesRead) !== st.size || await regular(path) !== id || await directory(root) !== dir) throw unavailable();
    return { result: decode(key, bytes.subarray(0, bytesRead)), id };
  } finally { await handle.close(); }
}

async function verify(scope) {
  if (await directory(scope.root) !== scope.dir || await regular(scope.lock) !== scope.owner) throw unavailable();
}

async function remove(scope) {
  await verify(scope);
  if (await regular(scope.path)) await unlink(scope.path);
}

async function publish(scope, bytes, signal) {
  await verify(scope);
  const tmp = join(scope.root, `.${randomUUID()}.tmp`);
  const handle = await open(tmp, 'wx', 0o600);
  try {
    let id;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      id = privateEntry(await handle.stat(big));
    } finally { await handle.close(); }
    await verify(scope);
    if (await regular(tmp) !== id || await regular(scope.path)) throw unavailable();
    signal?.throwIfAborted();
    await rename(tmp, scope.path);
  } catch (error) {
    if (await directory(scope.root) === scope.dir) await unlink(tmp).catch(() => {});
    throw error;
  }
  if (signal?.aborted) { await remove(scope); signal.throwIfAborted(); }
}

async function acquire(scope, signal) {
  const deadline = performance.now() + 5000; // Independent of the injected cache clock.
  for (;;) {
    signal?.throwIfAborted();
    if (await directory(scope.root) !== scope.dir) throw unavailable();
    await regular(scope.lock); // Reject aliases before attempting dead-owner recovery.
    try { return await acquireOwnerLock(scope.lock); }
    catch (error) {
      if (performance.now() >= deadline || (error.code !== 'EEXIST' && !(windows && error.code === 'EPERM'))) throw unavailable();
      await delay(25, undefined, { signal });
    }
  }
}

async function locked(scope, signal, fn) {
  const owner = await acquire(scope, signal);
  try {
    scope.owner = await regular(scope.lock);
    if (!scope.owner) throw unavailable();
    await verify(scope);
    signal?.throwIfAborted();
    return await fn();
  } finally {
    if (await directory(scope.root) !== scope.dir) throw unavailable();
    await owner.release();
  }
}

// A waiter may leave immediately but cannot cancel the producer's probe.
async function waitFor(promise, signal) {
  signal?.throwIfAborted();
  let abort, timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(unavailable()), 30000);
    abort = () => reject(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([promise, limit]); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

/** root and the scope digest come from the trusted caller, never MCP arguments.
 * read is observational only. Only check can authorize reuse of a success. */
export function createHealthStore({ root, now = Date.now, ttlMs = 900000 }) {
  if (typeof root !== 'string' || !isAbsolute(root) || /[\x00-\x1f]/.test(root) || root.split(/[\\/]/).includes('..') ||
      (windows && (!/^[A-Za-z]:[\\/]/.test(root) || /[:<>"|*?]/.test(root.slice(2)) || root.slice(3).split(/[\\/]/).some(p => p !== '.' && /[. ]$/.test(p)))) ||
      resolve(root) === parse(resolve(root)).root || typeof now !== 'function' || !Number.isSafeInteger(ttlMs) || ttlMs < 0) {
    throw new TypeError('Expected a private absolute health directory, clock and nonnegative TTL.');
  }
  root = resolve(root);
  function scopeOf(key) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new TypeError('Invalid health scope digest.');
    return { root, key, path: join(root, `${key}.json`), lock: join(root, `${key}.lock`) };
  }
  function clock() {
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0 || time > 8640000000000000) throw unavailable();
    return time;
  }
  function fresh({ checkedAt }) {
    const age = clock() - Date.parse(checkedAt);
    return age >= 0 && age < ttlMs;
  }
  async function read(key) {
    const scope = scopeOf(key);
    try {
      scope.dir = await directory(root);
      const row = scope.dir && await readRecord(scope);
      if (!row) return { status: 'unchecked' };
      return fresh(row.result) ? row.result : { status: 'stale', checkedAt: row.result.checkedAt };
    } catch { throw unavailable(); }
  }
  async function invalidate(key) {
    const scope = scopeOf(key), id = normalize(scope.path), pending = flights.get(id);
    // Subsequent checks must wait for removal, not join an older probe or read
    // its result from disk while the invalidation waits for the owner lock.
    const barrier = (async () => {
      try {
        // Also order against an earlier check still creating its directory and
        // not yet holding the lock. A failed probe must not suppress removal.
        if (pending) await waitFor(pending.catch(() => {}));
        scope.dir = await directory(root, true);
        await locked(scope, undefined, () => remove(scope));
      } catch { throw unavailable(); }
    })();
    flights.set(id, barrier);
    try { await barrier; }
    finally { if (flights.get(id) === barrier) flights.delete(id); }
  }
  async function probe(scope, run, refresh, signal) {
    let thrown;
    try {
      scope.dir = await directory(root, true);
      // A generation change while waiting is another process's completed probe,
      // not a cache hit predating a forced refresh. Never reuse a stored failure.
      const before = await regular(scope.path);
      const outcome = await locked(scope, signal, async () => {
        const row = await readRecord(scope);
        if (row?.result.status === 'healthy' && fresh(row.result) && (!refresh || before !== row.id)) {
          return row.result;
        }
        // Invalidate BEFORE running, including crashes, cancellation and throws.
        await remove(scope);
        signal?.throwIfAborted();
        let value;
        try { value = await run(); }
        catch (error) { thrown = { error }; throw error; }
        signal?.throwIfAborted();
        const result = resultOf(value), checkedAt = new Date(clock()).toISOString();
        await publish(scope, encode(scope.key, result, checkedAt), signal);
        return { ...result, checkedAt, cached: false };
      });
      signal?.throwIfAborted();
      return outcome;
    } catch {
      if (thrown) throw thrown.error; // Even a simultaneous release error must not mask run().
      signal?.throwIfAborted();
      throw unavailable();
    }
  }
  async function check(key, run, { refresh = false, signal } = {}) {
    const scope = scopeOf(key), id = normalize(scope.path);
    if (typeof run !== 'function' || typeof refresh !== 'boolean') throw new TypeError('Invalid health check.');
    signal?.throwIfAborted();
    const pending = flights.get(id);
    if (pending) {
      const result = await waitFor(pending, signal);
      signal?.throwIfAborted();
      // A forced refresh cannot be satisfied by an ordinary cached read; nor
      // may a caller with a stricter TTL inherit a longer-lived cache hit.
      if (result && (!result.cached || (!refresh && fresh(result)))) return { ...result };
      return check(key, run, { refresh, signal });
    }
    const flight = probe(scope, run, refresh, signal);
    flights.set(id, flight);
    try {
      const result = await flight;
      signal?.throwIfAborted();
      return { ...result };
    } finally { if (flights.get(id) === flight) flights.delete(id); }
  }
  return { read, check, invalidate };
}
