import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createCollaborationService, createCollaborationReader } from '../collab-core/index.mjs';
import { createCollaborationTools, createRunnerExecutor } from './collaboration.mjs';
import { startMcpServer } from './server.mjs';

function gate() { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }
test('cancelling an active stdio wait suppresses its reply without aborting the durable executor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-wait-'));
  const input = new PassThrough(), output = new PassThrough(), replies = [];
  const running = Promise.withResolvers(), waiting = Promise.withResolvers(), finish = gate();
  const jobs = createCollaborationService({ root, async execute(_, { signal }) {
    running.resolve(signal); await finish.promise; return { text: 'done' };
  } });
  const server = startMcpServer({ input, output, serviceFactory: () => ({
    wait(...args) { const result = jobs.wait(...args); waiting.resolve({ result }); return result; },
    close: () => jobs.close(),
  }) });
  t.after(async () => { finish.release(); await server.close(); await rm(root, { recursive: true, force: true }); });
  output.on('data', chunk => replies.push(JSON.parse(chunk)));
  const { jobId } = await jobs.send({ backend: 'codex', cwd: root, session: 'agy-default', requestId: 'r1', prompt: 'fixture' });
  const signal = await running.promise;
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  send(1, 'tools/call', { name: 'collab_wait', arguments: { jobId } });
  const { result } = await waiting.promise;
  send(1, 'ping');
  send(undefined, 'notifications/cancelled', { requestId: 1 });
  send('1', 'ping');
  assert.equal(signal.aborted, false);
  finish.release();
  assert.equal((await result).job.state, 'completed');
  await setImmediate();
  assert.deepEqual(replies.map(r => [r.id, r.error?.data.code]), [[1, 'DUPLICATE_REQUEST'], ['1', undefined]]);
});

test('three public rounds share a channel, emit before completion, replay without duplicate execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-integrated-'));
  const ends = [gate(), gate(), gate()];
  const starts = [gate(), gate(), gate()];
  let count = 0;
  const execute = createRunnerExecutor({
    withSessionLock: async (_args, fn) => fn(),
    run: async args => {
      assert.equal(args.action, 'send');
      assert.equal(Object.hasOwn(args, 'autoEnsure'), false);
      const n = count++;
      await args.onEvent({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: `公开进展 ${n + 1}` });
      await args.onEvent({ type: 'text_delta', stream: 'thought', tag: 'agent_thought_chunk', text: 'PRIVATE_FIXTURE_NOT_TO_STORE' });
      starts[n].release(); await ends[n].promise;
      return { ok: true, text: `第${n + 1}轮完成`, stopReason: 'end_turn' };
    },
  });
  const service = createCollaborationService({ root, execute });
  const reader = createCollaborationReader({ root });
  t.after(async () => { ends.forEach(x => x.release()); await service.close(); await rm(root, { recursive: true, force: true }); });
  const call = createCollaborationTools({ service });
  let channel;
  for (let n = 0; n < 3; n++) {
    const input = { requestId: `round-${n + 1}`, cwd: root, prompt: `第${n + 1}轮只读测试` };
    const job = await call('collab_send', input);
    if (channel) assert.equal(job.channelId, channel); else channel = job.channelId;
    await starts[n].promise;
    const live = await reader.events({ jobId: job.jobId, afterSeq: 0, limit: 100 });
    assert.ok(live.events.some(e => e.kind === 'message.delta' && e.payload.text.includes('公开进展')));
    assert.ok(!JSON.stringify(live).includes('PRIVATE_FIXTURE_NOT_TO_STORE'));
    assert.equal((await call('collab_status', { jobId: job.jobId })).state, 'running');
    assert.equal((await call('collab_wait', { jobId: job.jobId, timeoutMs: 0 })).timedOut, true);
    assert.equal((await call('collab_send', input)).jobId, job.jobId);
    ends[n].release();
    assert.equal((await call('collab_wait', { jobId: job.jobId, timeoutMs: 1000 })).job.state, 'completed');
    assert.equal((await call('collab_result', { jobId: job.jobId })).result.answer, `第${n + 1}轮完成`);
  }
  assert.equal(count, 3);
  const restored = createCollaborationService({ root, execute: async () => { throw new Error('must not execute'); } });
  t.after(() => restored.close());
  assert.equal((await restored.list({ limit: 10 })).jobs.length, 3);
  const replay = await createCollaborationTools({ service: restored })('collab_send', { requestId: 'round-3', cwd: root, prompt: '第3轮只读测试' });
  assert.equal(replay.state, 'completed');
});
