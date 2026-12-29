import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createSessionStore } from './sessions.mjs';

async function deadPid(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50)'], { stdio: 'ignore', windowsHide: true });
  const pid = child.pid;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  await exited;
  t.after(() => { try { process.kill(pid, 0); } catch {} });
  return pid;
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const lockPath = (root, key) => join(root, `${key}.lock`);

test('a live owner blocks a second store without takeover', async t => {
  const root = await fixture(t), key = 'live';
  const first = createSessionStore(root);
  await first.acquire(key);
  const second = createSessionStore(root);
  await assert.rejects(second.acquire(key), { code: 'DSH_ACP_SESSION_BUSY' });
  await first.release(key);
  await second.acquire(key);
  await second.dispose();
  const third = createSessionStore(root);
  await third.acquire(key);
  await third.dispose();
});

test('a lock whose recorded owner pid is gone is archived and reclaimed', async t => {
  const root = await fixture(t), key = 'dead', pid = await deadPid(t);
  await writeFile(lockPath(root, key), JSON.stringify({ pid, host: hostname(), token: randomUUID() }));
  const store = createSessionStore(root);
  const contenders = [store, ...Array.from({ length: 11 }, () => createSessionStore(root))];
  const results = await Promise.allSettled(contenders.map(s => s.acquire(key)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'DSH_ACP_SESSION_BUSY');
  const names = await readdir(root);
  assert.ok(names.includes(`${key}.lock`));
  assert.ok(names.some(name => name.startsWith(`${key}.lock.stale-`) && name.endsWith(`-${pid}`)), `stale archive missing: ${names.join(',')}`);
  await Promise.all(contenders.map(s => s.release(key)));
  assert.deepEqual((await readdir(root)).filter(name => name === `${key}.lock`), []);
});

test('another host, unreadable, malformed or oversized locks stay fail closed', async t => {
  const cases = [
    JSON.stringify({ pid: 1, host: 'other-host', token: 'fixture' }),
    'not json',
    JSON.stringify({ pid: 0, host: hostname(), token: 'fixture' }),
    JSON.stringify({ pid: 1.5, host: hostname(), token: 'fixture' }),
    ' '.repeat(2048),
  ];
  for (const [index, content] of cases.entries()) {
    const root = await fixture(t), key = `bad-${index}`;
    await writeFile(lockPath(root, key), content);
    await assert.rejects(createSessionStore(root).acquire(key), { code: 'DSH_ACP_SESSION_BUSY' });
  }
});
