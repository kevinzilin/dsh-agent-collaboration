import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { acquireOwnerLock } from '../collab-core/owner-lock.mjs';
import { createHealthStore } from './workspace-health-store.mjs';

const key = 'a'.repeat(64), other = 'b'.repeat(64);
const healthy = () => ({ status: 'healthy' });
const unavailable = { code: 'WORKSPACE_HEALTH_STORE_UNAVAILABLE' };
const unchecked = { status: 'unchecked' };
async function fixture(t) {
  const tmp = await realpath(tmpdir()), base = await mkdtemp(join(tmp, 'workspace-health-'));
  t.after(async () => {
    assert.ok(dirname(base) === tmp && base.startsWith(join(tmp, 'workspace-health-')));
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = join(base, 'cache'), path = join(root, `${key}.json`), lock = join(root, `${key}.lock`);
  return { base, root, path, lock, store: createHealthStore({ root }) };
}

test('read never creates a directory or takes a writer lock; exact digest, TTL, future timestamps and refresh', async t => {
  const { root, lock } = await fixture(t);
  let time = 1000, calls = 0;
  const now = () => time, run = () => { calls++; return healthy(); };
  const store = createHealthStore({ root, now }), again = createHealthStore({ root, now });
  assert.throws(() => createHealthStore({ root: 'relative' }), TypeError);
  for (const bad of [key.toUpperCase(), `${key}\n`, ['a'.repeat(64)], key.slice(1), '../x', null]) {
    await assert.rejects(store.check(bad, run), TypeError);
    await assert.rejects(store.read(bad), TypeError);
    await assert.rejects(store.invalidate(bad), TypeError);
  }
  assert.deepEqual(await store.read(key), unchecked);
  await assert.rejects(lstat(root), { code: 'ENOENT' });
  const checkedAt = new Date(time).toISOString();
  assert.deepEqual(await store.check(key, run), { status: 'healthy', checkedAt, cached: false });
  const owner = await acquireOwnerLock(lock);
  try { assert.deepEqual(await again.read(key), { status: 'healthy', checkedAt, cached: true }); }
  finally { await owner.release(); }
  assert.deepEqual(await again.read(other), unchecked);
  time--;
  assert.deepEqual(await store.read(key), { status: 'stale', checkedAt });
  time += 900000;
  assert.equal((await again.check(key, run)).cached, true);
  assert.equal(calls, 1);
  time++;
  assert.deepEqual(await again.read(key), { status: 'stale', checkedAt });
  assert.equal((await store.check(key, run)).cached, false);
  assert.equal((await again.check(key, run, { refresh: true })).cached, false);
  assert.equal(calls, 3);
  await store.invalidate(key);
  assert.deepEqual(await again.read(key), unchecked);
  assert.deepEqual(await readdir(root), []);
});

test('failures are observable but not reusable; no raw probe data in disk records or return values', async t => {
  const { store, path, root } = await fixture(t);
  for (const [status, code] of [['permission-blocked', 'WINDOWS_WORKSPACE_GRANT_DENIED'],
    ['runtime-error', 'WORKSPACE_PROBE_FAILED'], ['unknown', 'WORKSPACE_PROBE_UNKNOWN']]) {
    const result = await store.check(key, () => ({ status, code, stderr: 'sensitive', token: 'secret', checkedAt: 'forged', cached: true }));
    assert.deepEqual(result, { status, code, checkedAt: result.checkedAt, cached: false });
    assert.deepEqual(await store.read(key), { ...result, cached: true });
    assert.doesNotMatch(await readFile(path, 'utf8'), /sensitive|secret|forged|stderr|token|cached/);
    assert.deepEqual(await readdir(root), [`${key}.json`]);
  }
  assert.equal((await store.check(key, healthy)).cached, false);
  for (const invalid of [null, {}, { status: 'healthy', code: 'WORKSPACE_PROBE_FAILED' },
    { status: 'unknown', code: 'sensitive' }, { status: 'sensitive' }, { status: 'toString' }]) {
    await assert.rejects(store.check(key, () => invalid, { refresh: true }), unavailable);
    assert.deepEqual(await store.read(key), unchecked);
  }
});

test('refresh invalidates before probing, preserves the exact thrown value and never admits an aborted probe', async t => {
  const { store, root } = await fixture(t);
  const again = createHealthStore({ root }), error = Object.assign(new Error('original'), { code: 'UNKNOWN_OUTCOME' });
  await store.check(key, healthy);
  await assert.rejects(store.check(key, async () => {
    assert.deepEqual(await again.read(key), unchecked);
    throw error;
  }, { refresh: true }), e => e === error);
  assert.deepEqual(await again.read(key), unchecked);
  await store.check(key, healthy);
  const ctl = new AbortController();
  await assert.rejects(store.check(key, () => { ctl.abort(error); return healthy(); },
    { refresh: true, signal: ctl.signal }), e => e === error);
  assert.deepEqual(await store.read(key), unchecked);
  await store.check(key, healthy);
  await assert.rejects(again.check(key, assert.fail, { signal: ctl.signal }), e => e === error);
});

test('one probe across instances, independent keys, cancelled waiter, refresh bypass and serialized invalidation', async t => {
  const { root, store } = await fixture(t);
  const again = createHealthStore({ root }), ctl = new AbortController();
  const ready = Promise.withResolvers(), finish = Promise.withResolvers();
  const first = store.check(key, async () => { ready.resolve(); return finish.promise; });
  await ready.promise;
  const second = again.check(key, assert.fail, { refresh: true });
  const aborted = again.check(key, assert.fail, { signal: ctl.signal });
  ctl.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal((await again.check(other, healthy)).status, 'healthy');
  const invalidated = again.invalidate(key);
  finish.resolve(healthy());
  assert.deepEqual(await first, await second);
  await invalidated;
  assert.deepEqual(await store.read(key), unchecked);
  await store.check(key, healthy);
  const [cached, forced] = await Promise.all([store.check(key, assert.fail), again.check(key, () => ({ status: 'unknown' }), { refresh: true })]);
  assert.equal(cached.cached, true);
  assert.equal(forced.status, 'unknown');
  let runs = 0;
  const checks = Array.from({ length: 12 }, () => createHealthStore({ root }).check(key, () => { runs++; return { status: 'runtime-error' }; }));
  assert.ok((await Promise.all(checks)).every(result => result.status === 'runtime-error'));
  assert.equal(runs, 1);
  assert.equal((await store.check(key, healthy)).cached, false);
});

test('unavailable state, oversized, altered, misfiled and linked records never confer health', async t => {
  const { base, root, path, store } = await fixture(t);
  await store.check(key, healthy);
  const valid = await readFile(path, 'utf8');
  for (const corrupt of ['{', 'x'.repeat(1025), valid.replace('healthy', 'unknown'), valid.replace('{', '{"extra":"secret",')]) {
    await writeFile(path, corrupt);
    await assert.rejects(store.read(key), unavailable);
    await assert.rejects(store.check(key, assert.fail), unavailable);
  }
  await writeFile(join(root, `${other}.json`), valid, { mode: 0o600 });
  await assert.rejects(store.read(other), unavailable);
  await writeFile(path, valid);
  await link(path, join(base, 'alias'));
  await assert.rejects(store.read(key), unavailable);
  await assert.rejects(store.check(key, assert.fail), unavailable);
  await assert.rejects(store.invalidate(key), unavailable);
  assert.equal(await readFile(path, 'utf8'), valid);
  const alias = join(base, 'linked');
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const dir of [alias, join(alias, 'new')]) {
    const bad = createHealthStore({ root: dir });
    await assert.rejects(bad.read(key), unavailable);
    await assert.rejects(bad.check(key, assert.fail), unavailable);
    await assert.rejects(bad.invalidate(key), unavailable);
  }
  await assert.rejects(lstat(join(root, 'new')), { code: 'ENOENT' });
});

test('contention honors cancellation, never steals or trusts the existing lock', async t => {
  const { root, lock, store } = await fixture(t);
  await mkdir(root, { mode: 0o700 });
  const owner = await acquireOwnerLock(lock);
  try {
    const original = await readFile(lock, 'utf8');
    await assert.rejects(store.check(key, assert.fail, { signal: AbortSignal.timeout(75) }), { name: 'TimeoutError' });
    assert.equal(await readFile(lock, 'utf8'), original);
  } finally { await owner.release(); }
  assert.equal((await store.check(key, healthy)).cached, false);
});

test('checks arriving after invalidation do not join the old in-flight success', async t => {
  const { root, store } = await fixture(t);
  const again = createHealthStore({ root });
  const ready = Promise.withResolvers(), finish = Promise.withResolvers();
  const first = store.check(key, async () => { ready.resolve(); return finish.promise; });
  await ready.promise;
  const clearing = again.invalidate(key);
  const second = store.check(key, () => ({ status: 'permission-blocked' }));
  finish.resolve(healthy());
  await Promise.all([first, clearing]);
  assert.equal((await second).status, 'permission-blocked');
  assert.equal((await again.read(key)).status, 'permission-blocked');
});

test('independent processes serialize the initial probe and recheck the winning cache entry', async t => {
  const { root, base, store } = await fixture(t);
  const url = new URL('./workspace-health-store.mjs', import.meta.url).href;
  const code = `import { createHealthStore } from ${JSON.stringify(url)};
    import { writeFile } from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    const result = await createHealthStore({root: process.argv[1]}).check(process.argv[2], async () => {
      await writeFile(process.argv[3], 'ran', {flag:'wx'});
      await delay(80);
      return {status:'healthy'};
    });
    if (result.status !== 'healthy') process.exitCode = 1;`;
  const children = Array.from({ length: 4 }, () => once(spawn(process.execPath,
    ['--input-type=module', '-e', code, root, key, join(base, 'marker')], { stdio: 'inherit', windowsHide: true }), 'exit'));
  assert.deepEqual((await Promise.all(children)).map(([status]) => status), [0, 0, 0, 0]);
  assert.equal((await store.read(key)).status, 'healthy');
});
