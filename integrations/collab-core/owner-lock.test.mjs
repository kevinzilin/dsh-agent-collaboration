import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireOwnerLock } from './owner-lock.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  assert.equal((await once(child, 'exit'))[0], 0);
  return { root, dead: { host: hostname(), pid: child.pid, token: randomUUID() } };
}

test('concurrent stale desktop lock recovery has one winner and an immutable archive', async t => {
  const { root, dead } = await setup(t);
  for (const name of ['jobs.lock', 'creations.lock']) {
    const path = join(root, name), text = JSON.stringify(dead);
    await writeFile(path, text);
    const results = await Promise.allSettled(Array.from({ length: 24 }, () => acquireOwnerLock(path)));
    const ok = results.filter(x => x.status === 'fulfilled');
    assert.equal(ok.length, 1);
    for (const x of results) if (x.status === 'rejected') assert.equal(x.reason.code, 'EEXIST');
    assert.equal(await readFile(`${path}.stale-${dead.token}-${dead.pid}`, 'utf8'), text);
    await assert.rejects(acquireOwnerLock(path), { code: 'EEXIST' });
    await ok[0].value.release();
    const next = await acquireOwnerLock(path);
    await ok[0].value.release(); // A repeated release cannot touch the next generation.
    await next.release();
  }
  assert.equal((await readdir(root)).length, 2);
});

test('a clean exit between inspection and the PID check cannot link a successor into the old archive', async t => {
  const { root, dead } = await setup(t);
  const path = join(root, 'handoff.lock');
  await writeFile(path, JSON.stringify(dead));
  const next = JSON.stringify({ host: hostname(), pid: process.pid, token: randomUUID() });
  // Reproduce the old owner releasing its file and the next writer acquiring
  // it before a delayed observer receives ESRCH for the previous PID.
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== dead.pid || signal !== 0) return kill(pid, signal);
    unlinkSync(path);
    writeFileSync(path, next, {flag:'wx'});
    throw Object.assign(new Error('previous owner exited'), {code:'ESRCH'});
  });
  await assert.rejects(acquireOwnerLock(path), {code:'EEXIST'});
  assert.equal(await readFile(path, 'utf8'), next);
  assert.equal(lstatSync(path).nlink, 1);
  assert.deepEqual(await readdir(root), ['handoff.lock']);
});

test('foreign, incomplete, legacy, fenced and interrupted recovery records cannot be stolen', async t => {
  const { root, dead } = await setup(t);
  const cases = [{ ...dead, host: 'foreign.invalid' }, { ...dead, token: 'short' }, { ...dead, token: undefined },
    { ...dead, fenced: true }, { pid: dead.pid, instance: randomUUID() }, { ...dead, pid: 2 ** 32 + dead.pid }];
  for (const [i, item] of cases.entries()) {
    const path = join(root, `${i}.lock`);
    await writeFile(path, JSON.stringify(item));
    await assert.rejects(acquireOwnerLock(path), { code: 'EEXIST' });
    assert.equal(await readFile(path, 'utf8'), JSON.stringify(item));
  }
  const path = join(root, 'interrupted.lock');
  await writeFile(path, JSON.stringify(dead));
  await link(path, `${path}.stale-${dead.token}-${dead.pid}`);
  await assert.rejects(acquireOwnerLock(path), { code: 'EEXIST' });
});

test('uncertain cleanup stays fenced and an old writer cannot release a changed identity', async t => {
  const { root } = await setup(t);
  const path = join(root, 'uncertain.lock'), lock = await acquireOwnerLock(path);
  await lock.fence(); await lock.fence();
  assert.equal(JSON.parse(await readFile(path, 'utf8')).fenced, true);
  await assert.rejects(lock.release(), { code: 'LOCK_MISMATCH' });
  const other = join(root, 'changed.lock'), changed = await acquireOwnerLock(other);
  await writeFile(other, 'changed');
  await assert.rejects(changed.release(), { code: 'LOCK_MISMATCH' });
  assert.equal(await readFile(other, 'utf8'), 'changed');
});
