import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { serveTools } from './protocol.mjs';

test('snapshot uses the per-request conversation resolver and keeps metadata out of tool arguments', async t => {
  const input = new PassThrough(), output = new PassThrough(), replies = [];
  const meta = { 'antigravity.google/conversation_id': 'private' };
  const server = serveTools({ input, output, tools: [{ name: 'collab_app_snapshot' }],
    conversationProject: id => id === 'private' ? '/workspace' : undefined,
    invoke: (name, args, signal, metadata) => ({ args, received: metadata?.['antigravity.google/conversation_id'] === 'private' }),
  });
  t.after(() => server.close());
  output.on('data', chunk => replies.push(JSON.parse(chunk)));
  for (const [id, _meta] of [meta, undefined].entries()) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'collab_app_snapshot', _meta } }) + '\n');
  }
  await setImmediate();
  assert.deepEqual(replies.map(r => r.result.structuredContent), [
    { args: {}, received: true, hostProject: '/workspace' }, { args: {}, received: false },
  ]);
});

test('stream disconnect publishes the same close promise before abort handlers can re-enter', async () => {
  const input = new PassThrough(), output = new PassThrough();
  let reentered, disposed = 0;
  const server = serveTools({ input, output, tools: [{ name: 'watch' }], dispose: () => disposed++,
    invoke(name, args, signal) {
      signal.addEventListener('abort', () => { reentered = server.close(); });
    },
  });
  input.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"watch"}}\n');
  input.emit('close');
  const closing = server.close();
  assert.equal(reentered, closing);
  await closing;
  assert.equal(disposed, 1);
  assert.equal(output.readableLength, 0);
});

test('resource reads share request ids and cancellation without taking over tool dispatch or leaking internal errors', async t => {
  const input = new PassThrough(), output = new PassThrough(), replies = [];
  const pending = Promise.withResolvers();
  const server = serveTools({
    input, output, tools: [{ name: 'probe' }], invoke: async () => ({ ok: true }),
    resources: [{ uri: 'ui://fixture' }],
    async readResource(uri) {
      if (uri === 'ui://fixture') return pending.promise;
      throw Error('private path');
    },
  });
  t.after(() => server.close());
  output.on('data', chunk => replies.push(JSON.parse(chunk.toString())));
  function send(id, method, params) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }
  send(1, 'resources/read', { uri: 'ui://fixture' });
  send(1, 'tools/call', { name: 'probe' });
  send(2, 'resources/read', { uri: 'ui://unknown' });
  send(3, 'tools/call', { name: 'probe' });
  send(undefined, 'notifications/cancelled', { requestId: 1 });
  pending.resolve({ contents: [] });
  await setImmediate();
  assert.equal(replies.length, 3);
  assert.equal(replies.find(r => r.id === 1).error.code, -32600);
  assert.equal(replies.find(r => r.id === 2).error.code, -32603);
  assert.deepEqual(replies.find(r => r.id === 3).result.structuredContent, { ok: true });
  assert.doesNotMatch(JSON.stringify(replies), /private path/);
});
