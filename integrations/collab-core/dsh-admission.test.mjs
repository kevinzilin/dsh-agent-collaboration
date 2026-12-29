import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, symlink, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createCollaborationService, createCollaborationReader } from './index.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const channel = input => `ch-${hash([input.backend, input.cwd, input.session])}`;
const normalized = input => ({ backend: input.backend, cwd: input.cwd, session: input.session, requestId: input.requestId, prompt: input.prompt, permissions: input.permissions ?? 'approve-reads', timeout: input.timeout ?? 180, ...(input.executionConfig ? { executionConfig: input.executionConfig } : {}) });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, execute = async () => ({ text: 'done' })) {
  const base = await mkdtemp(join(tmpdir(), 'collab-dsh-admission-'));
  const root = join(base, 'store'), cwd = join(base, 'Workspace');
  await mkdir(cwd); await mkdir(join(root, 'jobs'), { recursive: true });
  const service = createCollaborationService({ root, execute });
  t.after(async () => { await service.close(); await rm(base, { recursive: true, force: true }); });
  return { base, root, cwd, service, input: { backend: 'dsh', cwd, session: 'fixture', requestId: 'one', prompt: 'public task' } };
}
async function legacy(root, input, state = 'accepted', tail = '') {
  const jobId = `job-${randomUUID()}`, stamp = new Date().toISOString();
  const job = { schemaVersion: 1, jobId, channelId: channel(input), requestId: input.requestId, backend: input.backend, cwd: input.cwd, session: input.session, state, version: 1, createdAt: stamp, updatedAt: stamp, owner: { pid: process.pid, host: hostname(), token: 'fixture' }, payloadHash: hash(normalized(input)) };
  const path = join(root, 'jobs', `${jobId}.jsonl`);
  await writeFile(path, JSON.stringify({ schemaVersion: 1, job, events: [] }) + '\n' + tail);
  return { job, path };
}

test('DSH canonical directory identity and permissionMode hashing; non-DSH keeps exact nonexistent cwd', async t => {
  const seen = []; const { service, input, cwd, base } = await fixture(t, async value => { seen.push(value); return { text: 'done' }; });
  const canonical = process.platform === 'win32' ? (await realpath(cwd)).toLowerCase() : await realpath(cwd);
  const job = await service.send({ ...input, executionConfig: { permissionMode: 'read-only' } });
  await service.wait(job.jobId, 3000);
  assert.equal(job.cwd, canonical); assert.equal(job.channelId, channel({ ...input, cwd: canonical }));
  assert.equal(seen[0].cwd, canonical); assert.deepEqual(seen[0].executionConfig, { permissionMode: 'read-only' });
  assert.equal(Object.hasOwn(job, 'executionConfig'), false);
  assert.equal((await service.send({ ...input, cwd: canonical, executionConfig: { permissionMode: 'read-only' } })).jobId, job.jobId);
  for (const executionConfig of [undefined, { permissionMode: 'workspace-write' }]) await assert.rejects(service.send({ ...input, executionConfig }), { code: 'REQUEST_CONFLICT' });
  for (const executionConfig of [null, {}, [], { permissionMode: '' }, { permissionMode: ' ' }, { permissionMode: 'Read-Only' }, { permissionMode: 'read_only' }, { permissionMode: 'read-only\n' }, { permissionMode: 'a'.repeat(65) }, { permissionMode: 1 }, { model: '' }, { permissionMode: 'read-only', reasoningEffort: 1 }]) await assert.rejects(service.send({ ...input, executionConfig }), { code: 'INVALID_INPUT' });
  const selected = { ...input, requestId: 'selected', executionConfig: { permissionMode: 'read-only', model: 'm', reasoningEffort: 'high' } };
  const configured = await service.send(selected); await service.wait(configured.jobId, 3000);
  assert.deepEqual(seen[1].executionConfig, selected.executionConfig);
  assert.equal((await service.send({ ...selected, executionConfig: { model: 'm', reasoningEffort: 'high', permissionMode: 'read-only' } })).jobId, configured.jobId);
  for (const change of [{ model: 'n' }, { reasoningEffort: 'low' }]) await assert.rejects(service.send({ ...selected, executionConfig: { ...selected.executionConfig, ...change } }), { code: 'REQUEST_CONFLICT' });
  const file = join(base, 'not-a-directory'); await writeFile(file, 'fixture');
  for (const badCwd of [file, join(base, 'missing')]) await assert.rejects(service.send({ ...input, cwd: badCwd }), { code: 'INVALID_INPUT' });
  for (const backend of ['codex', 'antigravity']) {
    const raw = { ...input, backend, cwd: join(base, 'missing', backend), executionConfig: { model: 'native', reasoningEffort: 'high' } };
    const result = await service.send(raw); await service.wait(result.jobId, 3000);
    assert.equal(result.cwd, raw.cwd); assert.equal(result.channelId, channel(raw));
    await assert.rejects(service.send({ ...raw, executionConfig: { permissionMode: 'read-only' } }), { code: 'INVALID_INPUT' });
  }
});

for (const backend of ['codex', 'antigravity']) {
  test(`${backend} shares runner path.resolve identity without case-folding or following directory links`, async t => {
    const seen = [];
    const { root, service, input, cwd, base } = await fixture(t, async value => { seen.push(value); return { text: 'done' }; });
    const reader = createCollaborationReader({ root });
    const link = join(base, 'link'); await symlink(cwd, link, process.platform === 'win32' ? 'junction' : 'dir');
    const identity = { backend, cwd, session: input.session };
    const alias = { ...identity, cwd: `${cwd}${sep}missing${sep}..${sep}.` };
    const request = { ...input, ...alias };
    const receipt = await service.send(request);
    assert.equal((await service.wait(receipt.jobId, 3000)).job.state, 'completed');
    assert.equal(receipt.cwd, resolve(cwd)); assert.equal(seen[0].cwd, resolve(cwd));
    assert.equal(receipt.channelId, channel(identity));
    const other = createCollaborationService({ root, execute: () => assert.fail('must not execute') });
    t.after(() => other.close());
    await service.withIdleChannel(alias, async () => {
      assert.equal((await other.send({ ...request, cwd })).jobId, receipt.jobId);
      await assert.rejects(other.send({ ...request, cwd, requestId: 'new' }), { code: 'CHANNEL_BUSY' });
      await assert.rejects(other.withIdleChannel(identity, () => assert.fail('same path')), { code: 'CHANNEL_BUSY' });
      await assert.rejects(reader.assertChannelIdle({ ...identity, cwd: cwd + sep }), { code: 'CHANNEL_BUSY' });
      for (const distinct of [link, cwd.toUpperCase(), ...(process.platform === 'win32' ? [cwd[0] === cwd[0].toUpperCase() ? cwd[0].toLowerCase() + cwd.slice(1) : cwd[0].toUpperCase() + cwd.slice(1)] : [])]) {
        assert.equal((await reader.assertChannelIdle({ ...identity, cwd: distinct })).idle, true);
      }
    });
    assert.equal(seen.length, 1);
  });

  test(`${backend} legacy spelling replays with its own hash and blocks normalized sends, readers and controls`, async t => {
    const { root, service, input, cwd } = await fixture(t, () => assert.fail('must not execute'));
    const old = { ...input, backend, cwd: `${cwd}${sep}.` };
    const { job } = await legacy(root, old, 'unknown');
    const identity = { backend, cwd, session: old.session };
    assert.notEqual(channel(identity), job.channelId);
    assert.equal((await service.send({ ...old, cwd })).jobId, job.jobId);
    await assert.rejects(service.send({ ...old, cwd, prompt: 'changed' }), { code: 'REQUEST_CONFLICT' });
    await assert.rejects(service.send({ ...old, cwd, requestId: 'new' }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(service.withIdleChannel(identity, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
    await assert.rejects(createCollaborationReader({ root }).assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
    await legacy(root, { ...old, cwd }, 'completed');
    await assert.rejects(service.send(old), { code: 'REQUEST_CONFLICT' });
  });
}

test('DSH legacy raw/junction/case aliases block accepted and unknown, but identical replay never resends', async t => {
  let calls = 0; const { root, cwd, base, service, input } = await fixture(t, async () => { calls++; return { text: 'done' }; });
  const alias = join(base, 'link'); await symlink(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const variants = [cwd + '/', alias, ...(process.platform === 'win32' ? [cwd.toUpperCase()] : [])];
  for (const [index, oldCwd] of variants.entries()) {
    const old = { ...input, cwd: oldCwd, session: `alias-${index}` };
    const { job } = await legacy(root, old, index % 2 ? 'unknown' : 'accepted');
    assert.equal((await service.send({ ...old, cwd })).jobId, job.jobId);
    await assert.rejects(service.send({ ...old, cwd, requestId: 'new-request' }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(service.send({ ...old, cwd, requestId: 'new-config', executionConfig: { permissionMode: 'workspace-write' } }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(service.send({ ...old, cwd, prompt: 'changed' }), { code: 'REQUEST_CONFLICT' });
    await assert.rejects(service.withIdleChannel({ backend: 'dsh', cwd, session: old.session }, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
    await assert.rejects(createCollaborationReader({ root }).assertChannelIdle({ backend: 'dsh', cwd, session: old.session }), { code: 'CHANNEL_BUSY' });
  }
  assert.equal(calls, 0);
});

test('DSH duplicate legacy aliases fail closed instead of selecting an arbitrary request', async t => {
  const { root, cwd, service, input } = await fixture(t, () => assert.fail('must not execute'));
  await legacy(root, input, 'completed'); await legacy(root, { ...input, cwd: cwd + '/' }, 'completed');
  await assert.rejects(service.send(input), { code: 'REQUEST_CONFLICT' });
});

test('DSH full catalog scan retains matching terminal tails and conservatively blocks missing old cwd', async t => {
  const { root, base, service, input } = await fixture(t, () => assert.fail('must not execute'));
  for (let i = 0; i < 105; i++) await legacy(root, { ...input, session: `other-${i}` }, 'completed');
  const { path } = await legacy(root, { ...input, requestId: 'old' }, 'completed', '{');
  const before = await readFile(path);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(service.send(input), { code: 'CHANNEL_BUSY' });
    await assert.rejects(service.withIdleChannel({ backend: input.backend, cwd: input.cwd, session: input.session }, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
  }
  assert.deepEqual(await readFile(path), before);
  const tailJob = (await createCollaborationReader({ root }).list({ limit: 500 })).jobs.find(job => job.requestId === 'old');
  assert.equal(tailJob.state, 'unknown');
  assert.equal((await service.status(tailJob.jobId)).state, 'unknown');
  await assert.rejects(service.send(input), { code: 'CHANNEL_BUSY' });
  await assert.rejects(service.withIdleChannel({ backend: input.backend, cwd: input.cwd, session: input.session }, () => assert.fail('repaired tail must remain blocked')), { code: 'CHANNEL_BUSY' });
  const missing = { ...input, cwd: join(base, 'deleted-link'), session: 'missing', requestId: 'old' };
  await legacy(root, missing, 'unknown');
  await assert.rejects(service.send({ ...input, session: 'missing' }), { code: 'CHANNEL_BUSY' });
  await assert.rejects(service.send({ ...input, session: 'missing', requestId: 'old' }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(service.withIdleChannel({ backend: input.backend, cwd: input.cwd, session: 'missing' }, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
  // Proven other existing directory is independent, despite the same session.
  const other = join(base, 'other'); await mkdir(other);
  await legacy(root, { ...input, cwd: other, session: 'different' }, 'unknown');
  assert.equal(await service.withIdleChannel({ backend: input.backend, cwd: input.cwd, session: 'different' }, () => 'idle'), 'idle');
});

test('withIdleChannel serializes configuration before send across service instances; prompt holds no store lock', async t => {
  const entered = deferred(), releaseConfig = deferred(), enteredPrompt = deferred(), releasePrompt = deferred();
  const { root, service, input } = await fixture(t, async () => { enteredPrompt.resolve(); return releasePrompt.promise; });
  const second = createCollaborationService({ root, execute: async () => assert.fail('second must not execute') });
  t.after(() => second.close());
  const identity = { backend: input.backend, cwd: input.cwd, session: input.session };
  const config = second.withIdleChannel(identity, async () => { entered.resolve(); await releaseConfig.promise; return { configured: true }; });
  await entered.promise;
  await assert.rejects(service.send(input), { code: 'CHANNEL_BUSY' });
  await assert.rejects(service.withIdleChannel(identity, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
  await assert.rejects(createCollaborationReader({ root }).assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
  releaseConfig.resolve(); assert.deepEqual(await config, { configured: true });
  const job = await service.send(input); await enteredPrompt.promise;
  assert.equal((await second.status(job.jobId)).state, 'running');
  await assert.rejects(second.withIdleChannel(identity, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
  assert.equal(await second.withIdleChannel({ ...identity, session: 'independent' }, () => 'other-idle'), 'other-idle');
  releasePrompt.resolve({ text: 'done' }); await service.wait(job.jobId, 3000);
  assert.equal(await second.withIdleChannel(identity, () => 42), 42);
  await assert.rejects(second.withIdleChannel(identity, async () => { throw Object.assign(new Error('fixture'), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' }); }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  assert.equal(await second.withIdleChannel(identity, () => 'lock-released'), 'lock-released');
});

test('accepted receipt already blocks configuration before the native executor starts', async t => {
  const gate = deferred(); let started = false;
  const { service, input } = await fixture(t, async () => { started = true; return gate.promise; });
  const job = await service.send(input); assert.equal(job.state, 'accepted'); assert.equal(started, false);
  await assert.rejects(service.withIdleChannel({ backend: input.backend, cwd: input.cwd, session: input.session }, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
  gate.resolve({ text: 'done' }); await service.wait(job.jobId, 3000);
});

test('DSH control reserves the real directory across aliases without holding the store lock', async t => {
  let calls = 0; const { base, root, service, input } = await fixture(t, async () => { calls++; return { text: 'done' }; });
  const second = createCollaborationService({ root, execute: () => assert.fail('must not execute') }); t.after(() => second.close());
  const entered = deferred(), release = deferred(), reader = createCollaborationReader({ root });
  const alias = join(base, 'alias'); await symlink(input.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const identity = { backend: input.backend, cwd: input.cwd, session: input.session };
  const config = second.withIdleChannel({ ...identity, cwd: alias }, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  try {
    await assert.rejects(readFile(join(root, 'transaction.lock')), { code: 'ENOENT' });
    await assert.rejects(service.send(input), { code: 'CHANNEL_BUSY' });
    await assert.rejects(reader.assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
    await assert.rejects(service.withIdleChannel(identity, () => assert.fail('alias must block')), { code: 'CHANNEL_BUSY' });
    const other = await service.send({ ...input, cwd: base });
    assert.equal((await second.wait(other.jobId, 3000)).job.state, 'completed');
    assert.equal(calls, 1);
  } finally { release.resolve(); await config; }
  assert.equal((await reader.assertChannelIdle(identity)).idle, true);
});
