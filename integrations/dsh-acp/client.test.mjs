import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createAcpClient } from './client.mjs';
const fixture = fileURLToPath(new URL('./protocol-fixture.mjs', import.meta.url));
function client(t, mode) { const c = createAcpClient({ executable: process.execPath, args: [fixture, mode] }, { timeoutMs: 3000 }); t.after(() => c.dispose()); return c; }

function wire(t) {
  const stdin = new PassThrough(), stdout = new PassThrough(), sent = [];
  stdin.on('data', data => sent.push(JSON.parse(data)));
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill() {} });
  const c = createAcpClient({}, { launchFactory: () => ({ child, dispose() {} }) });
  t.after(() => c.dispose());
  return { c, stdout, sent };
}

test('list capability is checked only for session/list and before writing it', async t => {
  for (const list of [false, true]) {
    const { c, sent, stdout } = wire(t);
    const init = c.initialize();
    const sessionCapabilities = { resume: {}, close: {}, ...(list && { list: {} }) };
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: sent[0].id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities } } }) + '\n');
    await init;
    const pending = c.request('session/list');
    if (list) {
      assert.equal(sent[1].method, 'session/list');
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: sent[1].id, result: { sessions: [] } }) + '\n');
      assert.deepEqual(await pending, { sessions: [] });
    } else {
      await assert.rejects(pending, { code: 'DSH_ACP_CAPABILITY_MISSING' });
      assert.equal(sent.length, 1);
      assert.equal(c.closed, false);
    }
  }
});

test('ACP limits each UTF-8 frame and partial tail, not the entire read', async t => {
  const line = JSON.stringify({ jsonrpc: '2.0', method: '$/progress', params: '界'.repeat(400000) });
  for (const suffix of ['\n', '']) {
    const { c, stdout } = wire(t);
    const pending = c.request('session/new');
    stdout.write(line + '\n' + line + '\n' + line.slice(0, -2));
    assert.equal(c.closed, false);
    stdout.write('界'.repeat(300000) + '"}' + suffix);
    await assert.rejects(pending, { code: 'DSH_ACP_FRAME_LIMIT' });
  }
});

test('NDJSON handshake/config state and deny-once permission response', async t => {
  const c = client(t, 'permission'); await c.initialize();
  const s = await c.request('session/new', { cwd: process.cwd(), mcpServers: [] });
  await c.request('session/set_config_option', { sessionId: s.sessionId, configId: 'model', value: 'opaque' });
  assert.equal(c.configuration(s.sessionId)[0].currentValue, 'opaque');
  assert.equal((await c.request('session/prompt', { sessionId: s.sessionId, prompt: [] })).stopReason, 'end_turn');
  assert.throws(() => c.request('session/load', {}), { code: 'DSH_ACP_UNSUPPORTED' });
});
test('missing resume capability fails rather than using load', async t => { const c = client(t, 'missing-resume'); await assert.rejects(c.initialize(), { code: 'DSH_ACP_CAPABILITY_MISSING' }); });
test('non-protocol stdout fails closed without raw leakage', async t => { const c = client(t, 'noise'); await assert.rejects(c.initialize(), e => e.code === 'DSH_ACP_PROTOCOL_ERROR' && !e.message.includes('SENTINEL')); });
test('post-submit disconnect rejects without repeat and invalidates the live provider', async t => {
  const c = client(t, 'disconnect');
  await c.initialize();
  assert.equal(c.closed, false);
  await assert.rejects(c.request('session/prompt', { sessionId: 'native-fixture' }), { code: 'DSH_ACP_DISCONNECTED' });
  assert.equal(c.closed, true);
});
