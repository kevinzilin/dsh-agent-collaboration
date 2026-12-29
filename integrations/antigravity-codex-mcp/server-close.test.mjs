import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { createCollaborationService } from '../collab-core/index.mjs';
import { inspect, startMcpServer } from './server.mjs';

test('stdio EOF and explicit close drain the service and a pending native factory exactly once', async () => {
  const input = new PassThrough(), output = new PassThrough(), calls = [];
  const started = Promise.withResolvers(), adapter = Promise.withResolvers();
  const server = startMcpServer({ input, output,
    serviceFactory: () => ({ status: jobId => ({ jobId }), close: () => calls.push('close') }),
    nativeServiceFactory: () => { started.resolve(); return adapter.promise; },
  });
  const call = (id, name, args) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const reply = once(output, 'data');
  call(1, 'collab_status', { jobId: 'job' });
  assert.equal(JSON.parse((await reply)[0]).result.structuredContent.jobId, 'job');
  call(2, 'dsh_session', { action: 'status', cwd: process.cwd() });
  await started.promise;
  const ended = once(input, 'end');
  input.end();
  await ended;
  const closing = server.close();
  assert.equal(server.close(), closing);
  adapter.resolve({ status: () => calls.push('late status'), dispose: () => calls.push('dispose') });
  await closing;
  assert.equal(server.close(), closing);
  assert.deepEqual(calls, ['close', 'dispose']);
});

test('codex_close shares the exact dispatch channel and leaves the MCP service open', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-close-'));
  const gate = Promise.withResolvers();
  const jobs = createCollaborationService({ root, execute: () => gate.promise });
  t.after(async () => { await jobs.close(); await rm(root, { recursive:true, force:true }); });
  const id = { backend:'codex', cwd:root, session:'agy-review' };
  const send = () => jobs.send({ ...id, prompt:'fixture', requestId:'original' });
  let locks = 0, closes = 0;
  const close = () => inspect('close', { cwd:root, session:'review' }, {
    service: () => jobs,
    lock: async (a, fn) => {
      locks++;
      assert.equal(a.session, id.session);
      await assert.rejects(send(), { code:'CHANNEL_BUSY' });
      return fn();
    },
    execute: async input => {
      closes++;
      assert.equal(input.action, 'close');
      await assert.rejects(jobs.withIdleChannel(id, () => assert.fail('overlapping configuration')), { code:'CHANNEL_BUSY' });
      return { ok:true };
    },
  });
  assert.equal((await close()).session, 'review');
  const job = await send();
  await assert.rejects(close(), { code:'CHANNEL_BUSY' });
  gate.resolve({ status:'unknown' });
  assert.equal((await jobs.wait(job.jobId, 3000)).job.state, 'unknown');
  await assert.rejects(close(), { code:'CHANNEL_BUSY' });
  assert.equal(locks, 1);
  assert.equal(closes, 1);
});

test('codex_close honors an unresolved control across service instances', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-control-'));
  const open = () => createCollaborationService({ root, execute: () => assert.fail('no prompt') });
  const original = open(), current = open();
  t.after(async () => { await original.close(); await current.close(); await rm(root, { recursive:true, force:true }); });
  const id = { backend:'codex', cwd:root, session:'agy-default' };
  await original.withIdleChannel(id, () => ({ status:'unknown' }));
  await original.close();
  await assert.rejects(inspect('close', { cwd:root }, {
    service: () => current, lock: () => assert.fail('no runner lock'), execute: () => assert.fail('no close'),
  }), { code:'CHANNEL_BUSY' });
});
