import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createSessionStore, defaultSessionRoot, scopeKey } from './session-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'session-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { backend: 'codex', cwd: join(root, 'Project'), session: 'main' };
  const dir = join(root, scopeKey(scope));
  const record = { schema: 1, recordId: randomUUID(), backend: scope.backend, cwd: scope.cwd,
    name: scope.session, state: 'idle', launcher: ['node', 'agent.mjs'], nativeSessionId: null,
    agentSessionId: 'agent-1', selection: { model: 'alpha', reasoningEffort: 'high' },
    configOptions: [{ id: 'model', currentValue: 'alpha' }], history: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  return { root, scope, dir, record, store: createSessionStore({ root }),
    path: join(dir, 'session.json'), lock: join(dir, 'turn.lock') };
}

test('key normalizes cwd only according to the host platform and isolates identities', async t => {
  const { root, scope } = await fixture(t);
  assert.equal(defaultSessionRoot(root), join(root, '.dsh-collab', 'acp-v1'));
  const key = scopeKey(scope);
  assert.match(key, /^[0-9a-f]{64}$/);
  const other = changes => scopeKey({ ...scope, ...changes });
  assert.equal(other({ cwd: scope.cwd + '/sub/..' }), key);
  assert.equal(other({ cwd: scope.cwd.toLowerCase() }) === key, process.platform === 'win32');
  assert.notEqual(other({ session: 'Main' }), key);
  assert.notEqual(other({ backend: 'antigravity' }), key);
  assert.notEqual(other({ cwd: root }), key);
});

test('independent stores exclude each other, then a waiting writer acquires a fresh lease', async t => {
  const { store, root, scope, lock } = await fixture(t);
  const other = createSessionStore({ root });
  let waiting, token;
  await store.withLock(scope, async () => {
    const owner = JSON.parse(await readFile(lock, 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.token && Date.parse(owner.createdAt));
    token = owner.token;
    await assert.rejects(other.withLock(scope, assert.fail), { code: 'SESSION_BUSY' });
    waiting = other.withLock(scope, async () => JSON.parse(await readFile(lock, 'utf8')).token,
      { waitMs: 2000, pollMs: 5 });
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  assert.notEqual(await waiting, token);
  assert.equal(await store.isLocked(scope), false);
});

test('timeout and abort never reclaim even a very old lock with a dead pid', async t => {
  const { store, scope, dir, lock } = await fixture(t);
  await mkdir(dir);
  const old = JSON.stringify({ pid: -1, token: randomUUID(), createdAt: new Date(0).toISOString() });
  await writeFile(lock, old);
  await assert.rejects(store.withLock(scope, assert.fail, { waitMs: 20 }), { code: 'SESSION_BUSY' });
  const controller = new AbortController();
  const waiting = store.withLock(scope, assert.fail, { waitMs: 2000, signal: controller.signal });
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(await readFile(lock, 'utf8'), old);
});

test('released leases cannot write, including a write still awaiting temporary file creation', async t => {
  const { store, scope, record, dir } = await fixture(t);
  const lost = { code: 'SESSION_LOCK_LOST' };
  let late, pending;
  await assert.rejects(store.withLock(scope, async lease => {
    late = lease;
    pending = assert.rejects(lease.commit(record), lost);
    throw new Error('callback failed');
  }), /callback failed/);
  await pending;
  await store.withLock(scope, async () => {
    await assert.rejects(late.commit(record), lost);
    await assert.rejects(late.quarantine('CLEANUP_FAILED'), lost);
  });
  assert.deepEqual(await readdir(dir), []);
});

test('replacement lock survives finally and prevents both kinds of write', async t => {
  const { store, scope, record, lock } = await fixture(t);
  const replacement = JSON.stringify({ token: randomUUID() });
  await store.withLock(scope, async lease => {
    await writeFile(lock, replacement);
    await assert.rejects(lease.commit(record), { code: 'SESSION_LOCK_LOST' });
    await assert.rejects(lease.quarantine('CLEANUP_FAILED'), { code: 'SESSION_LOCK_LOST' });
  });
  assert.equal(await readFile(lock, 'utf8'), replacement);
  assert.equal(await store.readSnapshot(scope), null);
});

test('missing snapshots create nothing, commits replace atomically and verify reads disk again', async t => {
  const { store, scope, record, root, path, dir } = await fixture(t);
  assert.equal(await store.readSnapshot(scope), null);
  assert.deepEqual(await readdir(root), []);
  await store.withLock(scope, async lease => {
    assert.equal(await lease.read(), null);
    await lease.commit({ ...record, state: 'reserved' });
    await lease.commit(record);
    const saved = JSON.parse(await readFile(path, 'utf8'));
    const cwd = process.platform === 'win32' ? resolve(scope.cwd).toLowerCase() : resolve(scope.cwd);
    assert.deepEqual(saved, { ...record, cwd });
    assert.deepEqual(await lease.verify(), saved);
    assert.deepEqual(await store.readSnapshot(scope), { ...saved, locked: true });
    await assert.rejects(lease.commit({ ...record, recordId: '' }), { code: 'SESSION_CORRUPT' });
    assert.deepEqual(await lease.read(), saved);
    await writeFile(path, JSON.stringify({ ...saved, state: 'closed' }));
    assert.equal((await lease.verify()).state, 'closed');
  });
  assert.equal((await store.readSnapshot(scope)).locked, false);
  assert.deepEqual(await readdir(dir), ['session.json']);
});

test('failed lock write leaves no empty lease', async t => {
  const { store, scope } = await fixture(t);
  const file = await open(import.meta.filename);
  await file.close();
  t.mock.method(Object.getPrototypeOf(file), 'writeFile', async () => { throw new Error('disk full'); }, { times: 1 });
  await assert.rejects(store.withLock(scope, assert.fail), /disk full/);
  await store.withLock(scope, () => {});
});

for (const [label, cases] of [
  ['record', ['{', 'null', { schema: 2 }, { state: 'oops' }, { name: 'different' }, { backend: 'antigravity' }, { cwd: tmpdir() }]],
  ['history', [null, {}, [null], [{ role: 1, textPreview: '' }], [{ role: 'user' }]].map(history => ({ history }))],
]) test(`${label} errors fail closed across all read paths`, async t => {
  const { store, scope, path, record } = await fixture(t);
  await store.withLock(scope, async lease => {
    for (const bad of cases) {
      const raw = typeof bad === 'string' ? bad : JSON.stringify({ ...record, ...bad });
      await writeFile(path, raw);
      for (const action of [lease.read, lease.verify, () => store.readSnapshot(scope),
        () => lease.quarantine('CLEANUP_FAILED')]) {
        await assert.rejects(action(), { code: 'SESSION_CORRUPT' });
      }
      assert.equal(await readFile(path, 'utf8'), raw);
    }
  });
});

test('failed rename cleans up the temporary file and releases the lock', async t => {
  const { store, scope, path, record, dir } = await fixture(t);
  await mkdir(path, { recursive: true });
  await store.withLock(scope, async lease => {
    await assert.rejects(lease.commit(record), e => e.syscall === 'rename');
  });
  assert.deepEqual(await readdir(dir), ['session.json']);
});

test('quarantine creates or preserves identity and never saves free-form details', async t => {
  const { store, scope, path } = await fixture(t);
  await store.withLock(scope, lease => lease.quarantine('CLEANUP_FAILED', { error: 'private' }));
  const first = await store.readSnapshot(scope);
  assert.equal(first.state, 'unknown');
  assert.equal(first.quarantineReason, 'CLEANUP_FAILED');
  assert.ok(first.recordId && Date.parse(first.updatedAt));
  assert.doesNotMatch(await readFile(path, 'utf8'), /private/);
  await store.withLock(scope, lease => lease.quarantine('private error message'));
  const next = await store.readSnapshot(scope);
  assert.equal(next.recordId, first.recordId);
  assert.equal(next.state, 'unknown');
  assert.equal(next.quarantineReason, 'OUTCOME_UNKNOWN');
});

test('only bounded public previews and schema fields reach disk', async t => {
  const { store, scope, record, path } = await fixture(t);
  const history = Array.from({ length: 101 }, (_, i) => ({
    role: 'user', timestamp: record.createdAt, textPreview: String(i), thinking: 'private'
  }));
  history.push({ role: 'thinking', textPreview: 'private' },
    { role: 'assistant', textPreview: 'password=private ' + 'x'.repeat(5000) });
  await store.withLock(scope, async lease => {
    await lease.commit({ ...record, history, rawFrame: 'private', lastTurn: { requestId: '1', raw: 'private' } });
    for (const unsafe of [
      { launcher: ['agent', '--token=private'] },
      { launcher: ['agent', '--api-key', 'private'] },
      { configOptions: [{ id: 'access_token', currentValue: 'private' }] }
    ]) await assert.rejects(lease.commit({ ...record, ...unsafe }), { code: 'SESSION_UNSAFE' });
  });
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /private|thinking|rawFrame/);
  const saved = JSON.parse(raw).history;
  assert.equal(saved.length, 100);
  assert.equal(saved[0].textPreview, '2');
  assert.equal(saved.at(-1).textPreview.length, 4000);
});
