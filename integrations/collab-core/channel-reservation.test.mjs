import test from 'node:test';
import { RUNTIME_ERROR_CODES } from './error-codes.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCollaborationReader, createCollaborationService } from './index.mjs';

async function fixture(t, execute = async () => ({ text: 'done' })) {
  const root = await mkdtemp(join(tmpdir(), 'collab-reserve-'));
  const first = createCollaborationService({ root, execute });
  const second = createCollaborationService({ root, execute });
  t.after(async () => { await first.close(); await second.close(); await rm(root, { recursive: true, force: true }); });
  const identity = { backend: 'codex', cwd: root, session: 'fixture' };
  return { root, first, second, identity, reader: createCollaborationReader({ root }), input: { ...identity, requestId: 'once', prompt: 'fixture' } };
}

test('a control admits replays but no fresh work; a different job drains events and completes concurrently', async t => {
  let calls = 0;
  const { first, second, identity, input, reader } = await fixture(t, async (_, { onEvent }) => {
    calls++;
    await onEvent({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: 'live' });
    return { text: 'done' };
  });
  const receipt = await first.send(input);
  assert.equal((await first.wait(receipt.jobId, 3000)).job.state, 'completed');
  await first.withIdleChannel(identity, async () => {
    assert.equal((await second.send(input)).jobId, receipt.jobId);
    await assert.rejects(second.send({ ...input, prompt: 'changed' }), { code: 'REQUEST_CONFLICT' });
    await assert.rejects(second.send({ ...input, requestId: 'different' }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(second.withIdleChannel(identity, () => assert.fail('no second control')), { code: 'CHANNEL_BUSY' });
    await assert.rejects(reader.assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
    const other = await second.send({ ...input, cwd: join(input.cwd, 'different') });
    assert.equal((await first.wait(other.jobId, 3000)).job.state, 'completed');
    assert.equal((await reader.events({ jobId: other.jobId })).events.find(e => e.kind === 'message.delta').payload.text, 'live');
    assert.equal(await second.withIdleChannel({ ...identity, backend: 'antigravity' }, () => 17), 17);
    assert.equal(calls, 2);
    return { ok: true, action: 'configured' };
  });
  assert.equal((await reader.assertChannelIdle(identity)).idle, true);
});

test('only explicit rejections release a failed control, including returned errors', async t => {
  const { first, second, identity, reader } = await fixture(t);
  for (const code of [...RUNTIME_ERROR_CODES, 'SESSION_LOCKED', 'SESSION_OWNER_ACTIVE', 'SESSION_STATUS_UNKNOWN', 'CONFIGURATION_FAILED', 'DSH_ACP_CONFIGURATION_MISMATCH', 'DSH_ACP_WORKSPACE_UNAVAILABLE', 'INVALID_INPUT']) {
    const error = Object.assign(new Error('preflight'), { code });
    await assert.rejects(first.withIdleChannel(identity, () => { throw error; }), { code });
    assert.equal((await reader.assertChannelIdle(identity)).idle, true);
    const response = { ok: false, error };
    assert.equal(await second.withIdleChannel(identity, () => response), response);
    assert.equal((await reader.assertChannelIdle(identity)).idle, true);
  }
});

test('unknown, cancellation, transport and cleanup failures remain reserved after close', async t => {
  const { first, second, identity, reader, input } = await fixture(t);
  const outcomes = [
    new Error('unclassified'), {code:'RUNTIME_MODULE_MISMATCH',status:'unknown'},
    {code:'RUNTIME_MODULE_LOAD_FAILED',details:{cleanupErrors:[{}]}}, { code: 'TIMEOUT' }, { code: 'ABORTED' }, { code: 'ECONNRESET' },
    { code: 'CONFIGURATION_OUTCOME_UNKNOWN' }, { code: 'DSH_ACP_OUTCOME_UNKNOWN' },
    { code: 'CONFIGURATION_FAILED', details: { cleanupErrors: [{}] } },
    { code: 'SESSION_LOCKED', details: { detailCode: 'QUEUE_DISCONNECTED_BEFORE_ACK' } },
    { status: 'cancelled' }, { state: 'unknown' }, { ok: false, error: { code: 'SESSION_OUTCOME_UNKNOWN' } },
  ];
  for (const [i, outcome] of outcomes.entries()) {
    const id = { ...identity, session: `blocked-${i}` };
    if (outcome instanceof Error || outcome.code) await assert.rejects(first.withIdleChannel(id, () => { throw outcome; }), e => e === outcome);
    else assert.equal(await first.withIdleChannel(id, () => outcome), outcome);
  }
  await first.close();
  for (const i of outcomes.keys()) {
    const id = { ...identity, session: `blocked-${i}` };
    await assert.rejects(reader.assertChannelIdle(id), { code: 'CHANNEL_BUSY' });
    await assert.rejects(second.send({ ...input, ...id }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(second.withIdleChannel(id, () => assert.fail('no automatic recovery')), { code: 'CHANNEL_BUSY' });
  }
  assert.equal((await second.list()).jobs.length, 0);
});

test('replaced token or torn reservation is never deleted by a late control', async t => {
  const { root, first, reader, identity } = await fixture(t);
  for (const token of ['different', null]) {
    const id = { ...identity, session: token ?? 'torn' };
    const path = join(root, `${(await reader.assertChannelIdle(id)).channelId}.control`);
    let replacement;
    await assert.rejects(first.withIdleChannel(id, async () => {
      const record = JSON.parse(await readFile(path, 'utf8'));
      replacement = token ? JSON.stringify({ ...record, token }) : '{';
      await writeFile(path, replacement);
      return { ok: true };
    }), { code: 'CHANNEL_BUSY' });
    assert.equal(await readFile(path, 'utf8'), replacement);
    await assert.rejects(reader.assertChannelIdle(id), { code: 'CHANNEL_BUSY' });
  }
});

for (const mode of ['local', 'foreign', 'completed']) test(`after both terminal transactions fail reconcile only same-owner pending work: ${mode}`, async t => {
  let calls = 0;
  let started, startFailure;
  const running = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { startFailure = resolve; });
  const { root, first, second, reader, input, identity } = await fixture(t, async () => {
    calls++; started(); await gate; return { text: 'not committed' };
  });
  const job = await first.send(input);
  await running;
  const path = join(root, 'jobs', `${job.jobId}.jsonl`);
  const journal = await readFile(path, 'utf8');
  // A synthetic unreadable journal fails both commit paths immediately.
  await writeFile(path, 'invalid complete fixture record\n');
  startFailure();
  const deadline = Date.now() + 3000;
  while (first.ownsJob(job.jobId) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(first.ownsJob(job.jobId), false);
  if (mode !== 'local') {
    const restored = journal.trim().split('\n').map(line => JSON.parse(line));
    const latest = restored.at(-1).job;
    if (mode === 'foreign') latest.owner.token = 'other-owner';
    else latest.state = 'completed';
    const bytes = restored.map(record => JSON.stringify(record)).join('\n') + '\n';
    await writeFile(path, bytes);
    assert.equal((await first.status(job.jobId)).state, latest.state);
    assert.equal(await readFile(path, 'utf8'), bytes);
    assert.equal((await first.send(input)).jobId, job.jobId);
    assert.equal(calls, 1);
    return;
  }
  await writeFile(path, journal);
  assert.equal((await second.status(job.jobId)).state, 'running');
  assert.equal((await first.status(job.jobId)).state, 'unknown');
  assert.equal((await reader.status(job.jobId)).state, 'unknown');
  assert.equal((await first.send(input)).jobId, job.jobId);
  await assert.rejects(second.send({ ...input, requestId: 'fresh' }), { code: 'CHANNEL_BUSY' });
  await assert.rejects(reader.assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
  assert.equal(calls, 1);
});

test('owner process exit during callback leaves only that channel reserved', async t => {
  const { first, reader, identity, input, root } = await fixture(t);
  const source = `
    import { createCollaborationService } from ${JSON.stringify(new URL('./index.mjs', import.meta.url).href)};
    const s = createCollaborationService({ root: ${JSON.stringify(root)}, execute: () => process.exit(2) });
    await s.withIdleChannel(${JSON.stringify(identity)}, () => process.exit(37));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore', timeout: 10000 });
  assert.equal(child.status, 37);
  await assert.rejects(reader.assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
  await assert.rejects(first.send(input), { code: 'CHANNEL_BUSY' });
  assert.equal(await first.withIdleChannel({ ...identity, session: 'other' }, () => 'idle'), 'idle');
});
