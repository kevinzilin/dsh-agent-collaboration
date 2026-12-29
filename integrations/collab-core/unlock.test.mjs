import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCollaborationReader, createCollaborationService } from './index.mjs';
import { inspectBlockedChannels, unlockBlockedItems } from './unlock.mjs';

const cli = fileURLToPath(new URL('../../scripts/collab-unlock.mjs', import.meta.url));
const core = new URL('./index.mjs', import.meta.url).href;
const live = { pid: process.pid, host: hostname(), token: randomUUID() };
const dead = { ...live, pid: process.pid + 1 };
const isAlive = owner => owner.pid !== dead.pid;
const channelId = 'ch-' + 'f'.repeat(64);
const put = (path, data) => writeFile(path, JSON.stringify(data));
const absent = path => assert.rejects(readFile(path), { code: 'ENOENT' });
const child = args => {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
};

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'unlock-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const collabRoot = join(base, 'collab'), dshSessionsRoot = join(base, 'sessions');
  const roots = { collabRoot, dshSessionsRoot };
  const input = { backend: 'codex', cwd: base, session: 'sample', requestId: 'original', prompt: 'private fixture prompt' };
  const run = (selector, options = {}) => unlockBlockedItems({ ...roots, selector, dryRun: false, isAlive, ...options });
  const command = (...args) => child([cli, ...args, '--root', collabRoot, '--dsh-sessions', dshSessionsRoot, '--json']);
  return { ...roots, roots, input, base, run, command };
}

function unknown(root, input) {
  return child(['--input-type=module', '-e', [
    'import { createCollaborationService } from ' + JSON.stringify(core) + ';',
    'const service = createCollaborationService({root: process.argv[1], execute: async () => ({status:"unknown"})});',
    'const job = await service.send(JSON.parse(process.argv[2]));',
    'console.log(JSON.stringify((await service.wait(job.jobId, 3000)).job));',
    'await service.close();',
  ].join('\n'), root, JSON.stringify(input)]);
}

test('unknown blocks send until explicit archive, preserving evidence and restoring the same channel', async t => {
  const { roots, collabRoot: root, input, base } = await fixture(t);
  assert.deepEqual(await inspectBlockedChannels(roots), []);
  assert.deepEqual(await readdir(base), []);
  const { jobId, state } = unknown(root, input);
  assert.equal(state, 'unknown');
  const service = createCollaborationService({ root, execute: async () => ({ text: 'done' }) });
  const reader = createCollaborationReader({ root });
  const next = { ...input, requestId: 'fresh' };
  try {
    await assert.rejects(service.send(next), { code: 'CHANNEL_BUSY' });
    const before = await readdir(root);
    const [item] = await inspectBlockedChannels(roots);
    assert.equal(item.jobId, jobId);
    assert.equal(item.blockingReason, 'unknown');
    assert.equal(item.ownerAlive, false);
    const bytes = await readFile(item.filePath);
    const args = { ...roots, selector: { jobId } };
    const preview = await unlockBlockedItems(args);
    assert.deepEqual(preview.planned, [item]);
    assert.deepEqual(await readFile(item.filePath), bytes);
    assert.deepEqual(await readdir(root), before);
    const result = await unlockBlockedItems({ ...args, dryRun: false });
    assert.equal(result.ok, true);
    await absent(item.filePath);
    const audit = await readFile(join(root, 'unlock-audit.jsonl'), 'utf8');
    assert.ok(!audit.includes(input.prompt) && !audit.includes('token'));
    const entry = JSON.parse(audit);
    assert.equal(entry.previousState, 'unknown');
    assert.equal(entry.id, jobId);
    assert.equal(entry.channelId, item.channelId);
    assert.match(relative(root, entry.archivedTo), /^archived-unknown[\\/][^:\\/]+[\\/]jobs[\\/]/);
    assert.deepEqual(await readFile(entry.archivedTo), bytes);
    const { backend, cwd, session } = input;
    assert.equal((await reader.assertChannelIdle({ backend, cwd, session })).idle, true);
    const sent = await service.send(next);
    assert.equal((await service.wait(sent.jobId, 3000)).job.state, 'completed');
    assert.deepEqual(await inspectBlockedChannels(roots), []);
  } finally { await service.close(); }
});

test('live control and running job are protected, dead control requires a free store', async t => {
  const { roots, collabRoot: root, input, run } = await fixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const service = createCollaborationService({ root, execute: async () => { started.resolve(); return finish.promise; } });
  try {
    const { jobId } = await service.send(input);
    await started.promise;
    const active = await unlockBlockedItems({ ...roots, selector: { jobId }, dryRun: false });
    assert.equal(active.code, 'OWNER_STILL_ALIVE');
    assert.equal(active.skippedLive[0].state, 'running');
    assert.equal((await service.status(jobId)).state, 'running');
    const path = join(root, channelId + '.control'), lock = join(root, 'transaction.lock');
    await put(path, live);
    assert.equal((await run({ channelId })).code, 'OWNER_STILL_ALIVE');
    assert.deepEqual(JSON.parse(await readFile(path)), live);
    await put(path, dead);
    await put(lock, live);
    assert.equal((await run({ channelId })).code, 'STORE_LOCKED');
    const refused = await run({ includeStoreLock: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'OWNER_STILL_ALIVE');
    assert.deepEqual(JSON.parse(await readFile(lock)), live);
    await put(lock, dead);
    const recovered = await run({ includeStoreLock: true });
    assert.deepEqual(JSON.parse(await readFile(recovered.archived[0].archivedTo)), dead);
    await absent(lock);
    const result = await run({ channelId });
    await absent(path);
    assert.deepEqual(JSON.parse(await readFile(result.archived[0].archivedTo)), dead);
    finish.resolve({ text: 'done' });
    assert.equal((await service.wait(jobId, 3000)).job.state, 'completed');
  } finally { finish.resolve({ text: 'done' }); await service.close(); }
});

test('DSH related locks move with blocked sessions, excluding live owners and healthy sessions', async t => {
  const { dshSessionsRoot: root, roots, run, base } = await fixture(t);
  await mkdir(root);
  const identity = { cwd: base, session: 'sample', namespace: 'agy' };
  const keys = ['a','b','c','d','e','f'].map(char => char.repeat(64));
  const [a,b,c,d,e,f] = keys;
  const file = key => join(root, key + '.json'), lock = key => join(root, key + '.lock');
  for (const [key, state] of [[a,'unknown'], [b,'configuration_failed'], [c,'running'], [d,'idle'], [e,'creating']]) {
    await put(file(key), { identity, state, requests: ['private data'] });
  }
  for (const key of [a,b,c,f]) await put(lock(key), key === c ? live : dead);
  const items = await inspectBlockedChannels({ ...roots, isAlive });
  assert.equal(items.length, 5);
  assert.equal(items.find(item => item.key === a).namespace, 'agy');
  assert.equal(items.find(item => item.key === f).kind, 'dsh-lock');
  assert.equal((await run({ dshKey: c })).code, 'OWNER_STILL_ALIVE');
  const selector = { session: 'sample', cwd: process.platform === 'win32' ? base.toUpperCase() : base };
  assert.equal((await run({ ...selector, backend: 'codex' })).planned.length, 0);
  const result = await run({ ...selector, backend: 'dsh' });
  assert.equal(result.archived.length, 5);
  assert.deepEqual(result.skippedLive.map(item => item.key), [c]);
  for (const key of [a,b,e]) { await absent(file(key)); await absent(lock(key)); }
  for (const key of [c,d]) await readFile(file(key));
  assert.deepEqual(JSON.parse(await readFile(lock(c))), live);
  assert.deepEqual((await run({ allDead: true })).planned.map(item => item.key), [f]);
  await absent(lock(f));
  const audit = await readFile(join(root, 'unlock-audit.jsonl'), 'utf8');
  assert.ok(!audit.includes('private data') && !audit.includes(dead.token));
  for (const row of audit.trim().split('\n')) await readFile(JSON.parse(row).archivedTo);
});

test('incomplete tails, lost running owners and corrupt journals are inspected without repair', async t => {
  const { roots, collabRoot: root, input } = await fixture(t);
  const { jobId } = unknown(root, input);
  const path = join(root, 'jobs', jobId + '.jsonl');
  const records = (await readFile(path, 'utf8')).trim().split('\n');
  await writeFile(path, records.slice(0, -1).join('\n') + '\n');
  assert.equal((await inspectBlockedChannels(roots))[0].blockingReason, 'dead-owner');
  await appendFile(path, '{');
  assert.equal((await inspectBlockedChannels(roots))[0].blockingReason, 'incomplete-tail');
  await appendFile(path, '\n');
  const bytes = await readFile(path);
  assert.equal((await inspectBlockedChannels(roots))[0].blockingReason, 'corrupt');
  assert.deepEqual(await readFile(path), bytes);
  const recovered = await unlockBlockedItems({ ...roots, selector: { jobId }, dryRun: false });
  assert.deepEqual(await readFile(recovered.archived[0].archivedTo), bytes);
  await writeFile(path, '{\n');
  assert.equal((await unlockBlockedItems({ ...roots, selector: { jobId }, dryRun: false })).code, 'OWNER_STILL_ALIVE');
  assert.equal(await readFile(path, 'utf8'), '{\n');
});

test('a successor acquiring the DSH lock after inspection keeps both files', async t => {
  const { dshSessionsRoot: root, run } = await fixture(t);
  await mkdir(root);
  const key = 'a'.repeat(64), path = join(root, key + '.lock'), file = join(root, key + '.json');
  await put(path, dead);
  await put(file, { state: 'unknown' });
  const result = await run({ dshKey: key }, { isAlive: async () => {
    await rename(path, path + '.old');
    await put(path, live);
    return false;
  } });
  assert.equal(result.code, 'TARGET_CHANGED');
  assert.deepEqual(JSON.parse(await readFile(path)), live);
  assert.deepEqual(JSON.parse(await readFile(file)), { state: 'unknown' });
});

test('CLI list, default dry-run, confirmed unlock and repeat are local and non-interactive', async t => {
  const { collabRoot, command, input } = await fixture(t);
  const { jobId } = unknown(collabRoot, input);
  const [item] = command('list');
  assert.equal(item.jobId, jobId);
  const preview = command('unlock', '--job', jobId);
  assert.equal(preview.dryRun, true);
  assert.match(preview.hint, /--yes/);
  assert.ok(!JSON.stringify(preview).includes(input.prompt));
  await readFile(item.filePath);
  const result = command('unlock', '--channel', item.channelId, '--yes');
  assert.equal(result.archived.length, 1);
  await absent(item.filePath);
  assert.deepEqual(command('list'), []);
  assert.deepEqual(command('unlock', '--all-dead', '--yes').archived, []);
});
