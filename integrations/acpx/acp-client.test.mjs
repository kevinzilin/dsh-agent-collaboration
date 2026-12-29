import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAcpClient } from './acp-client.mjs';

const line = fields => JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n';
const session = { cwd: '/repo', sessionId: 'original' };
function fixture(t, options) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const writes = [];
  child.stdin.on('data', data => writes.push(JSON.parse(data)));
  const client = createAcpClient(child, options);
  t.after(() => client.dispose());
  const reply = result => child.stdout.write(line({ id: writes.at(-1).id, result }));
  return { child, client, writes, reply };
}

test('initialize is shared; new and both controls preserve native replies', async t => {
  const { client, writes, reply } = fixture(t);
  const init = client.initialize();
  const info = { agentCapabilities: { loadSession: true }, agentInfo: { name: 'agent' } };
  reply(info);
  assert.deepEqual(await init, info);
  assert.equal(await client.initialize(), await init);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].params, { protocolVersion: 1, clientCapabilities: {},
    clientInfo: { name: 'dsh-agent-collaboration', version: '1.0.0' } });
  const created = client.newSession(session);
  assert.deepEqual(writes.at(-1).params, { cwd: session.cwd, mcpServers: [] });
  const result = { sessionId: 's', configOptions: [], models: { currentModelId: 'a' } };
  reply(result);
  assert.deepEqual(await created, result);
  const invalid = client.newSession(session);
  reply({ sessionId: '  ' });
  await assert.rejects(invalid);
  const set = client.setOption('s', 'model', 'b');
  assert.equal(writes.at(-1).method, 'session/set_config_option');
  assert.deepEqual(writes.at(-1).params, { sessionId: 's', configId: 'model', value: 'b' });
  reply({});
  assert.deepEqual(await set, {});
  const legacy = client.setModel('s', 'b');
  assert.equal(writes.at(-1).method, 'session/set_model');
  assert.deepEqual(writes.at(-1).params, { sessionId: 's', modelId: 'b' });
  reply({ extra: 1 });
  assert.deepEqual(await legacy, { extra: 1 });
});

test('load never creates a replacement on missing capability, RPC error, or changed identity', async t => {
  for (const agentCapabilities of [{}, { loadSession: false }, { loadSession: true }]) {
    const { child, client, writes, reply } = fixture(t);
    const init = client.initialize();
    reply({ agentCapabilities });
    await init;
    const load = client.loadSession(session);
    if (agentCapabilities.loadSession) {
      await once(child.stdin, 'data');
      assert.deepEqual(writes.at(-1).params, { ...session, mcpServers: [] });
      child.stdout.write(line({ id: writes.at(-1).id, error: { code: -1, message: 'PRIVATE' } }));
    }
    await assert.rejects(load, { code: 'SESSION_RESUME_FAILED', message: 'SESSION_RESUME_FAILED' });
    assert.deepEqual(writes.map(w => w.method), agentCapabilities.loadSession ? ['initialize', 'session/load'] : ['initialize']);
  }
  const { client, writes, reply } = fixture(t);
  const load = client.loadSession(session);
  reply({ sessionId: 'replacement' });
  await assert.rejects(load, { code: 'SESSION_MISMATCH' });
  assert.deepEqual(writes.map(w => w.method), ['session/load']);
  const invalid = client.loadSession(session);
  reply(null);
  await assert.rejects(invalid, { code: 'SESSION_RESUME_FAILED' });
});

test('replay is observable before the prompt; onWritten waits for the sole write callback', async t => {
  const events = [];
  const { child, client, writes, reply } = fixture(t, { onFrame(message, direction) {
    events.push([direction, message.method ?? 'response', client.hasActivePrompt()]);
  } });
  const load = client.loadSession(session);
  const update = line({ method: 'session/update', params: { sessionId: session.sessionId } });
  child.stdout.write(update);
  reply({ configOptions: [] });
  assert.deepEqual(await load, { sessionId: session.sessionId, configOptions: [] });
  const prompt = client.prompt({ ...session, text: 'hello', onWritten: () => events.push(writes.at(-1).method) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1), 'session/prompt');
  assert.deepEqual(writes.at(-1).params.prompt, [{ type: 'text', text: 'hello' }]);
  await assert.rejects(client.prompt(session), { code: 'SESSION_BUSY' });
  child.stdout.write(update);
  reply({ stopReason: 'end_turn', extra: true });
  assert.deepEqual(await prompt, { stopReason: 'end_turn', extra: true });
  assert.deepEqual(events, [['outbound', 'session/load', false], ['inbound', 'session/update', false],
    ['inbound', 'response', false], ['outbound', 'session/prompt', true], 'session/prompt',
    ['inbound', 'session/update', true], ['inbound', 'response', true]]);
  assert.equal(writes.length, 2);
  assert.equal(client.hasActivePrompt(), false);
});

for (const trigger of ['abort', 'timeout', 'manual']) test(`${trigger}: cancel is a notification; only the prompt receipt settles`, async t => {
  const { child, client, writes } = fixture(t, { controlTimeoutMs: 1 });
  const controller = new AbortController();
  const blocks = [{ type: 'text', text: 'blocks' }];
  const prompt = client.prompt({ ...session, blocks, signal: controller.signal, timeoutMs: trigger === 'timeout' ? 5 : undefined });
  const sent = once(child.stdin, 'data');
  if (trigger === 'abort') controller.abort();
  if (trigger === 'manual') client.cancel(session.sessionId);
  await sent;
  client.cancel(session.sessionId);
  assert.deepEqual(writes[0].params.prompt, blocks);
  assert.deepEqual(writes[1], { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session.sessionId } });
  assert.equal(writes.length, 2);
  assert.equal(client.hasActivePrompt(), true);
  assert.equal(await Promise.race([prompt, Promise.resolve('pending')]), 'pending');
  child.stdout.write(line({ id: writes[0].id, result: { stopReason: 'cancelled' } }));
  assert.deepEqual(await prompt, { stopReason: 'cancelled' });
  assert.equal(client.hasActivePrompt(), false);
});

test('pre-abort and synchronous write failure cannot mark or resend a prompt', async t => {
  const { child, client, writes } = fixture(t);
  await assert.rejects(client.prompt({ ...session, signal: AbortSignal.abort() }), { name: 'AbortError' });
  let attempts = 0, marked = false;
  child.stdin.write = () => { attempts++; throw Error('PRIVATE'); };
  await assert.rejects(client.prompt({ ...session, onWritten: () => { marked = true; } }), { code: 'ACP_WRITE_FAILED' });
  assert.equal(attempts, 1);
  assert.equal(marked, false);
  assert.equal(writes.length, 0);
});

test('asynchronous EPIPE rejects even an early reply without marking the prompt written', async t => {
  const { child, client } = fixture(t);
  child.stdin._write = (_, encoding, done) => setImmediate(done, Object.assign(Error('PRIVATE'), { code: 'EPIPE' }));
  const onWritten = t.mock.fn(), prompt = client.prompt({ ...session, onWritten });
  child.stdout.write(line({ id: 1, result: { stopReason: 'end_turn' } }));
  await assert.rejects(prompt, { code: 'ACP_WRITE_FAILED' });
  assert.equal(onWritten.mock.callCount(), 0);
});

test('permission RPC IDs may collide with outbound IDs; only the outcome is transmitted', async t => {
  const events = [];
  const outcome = { outcome: 'selected', optionId: 'once' };
  const { child, client, writes } = fixture(t, {
    onFrame: (_, direction) => events.push(direction),
    async onPermission(params) { events.push(params.sessionId); return { outcome, decision: 'approved', kind: 'read' }; },
  });
  const prompt = client.prompt(session);
  const id = writes[0].id;
  child.stdout.write(line({ method: 'session/request_permission', id, params: session }));
  await Promise.resolve();
  assert.deepEqual(events, ['outbound', 'inbound', session.sessionId, 'outbound']);
  assert.deepEqual(writes[1], { jsonrpc: '2.0', id, result: { outcome } });
  child.stdout.write(line({ id, result: { stopReason: 'end_turn' } }));
  await prompt;
});

test('default or failed permission callbacks deny without exposing errors', async t => {
  for (const onPermission of [undefined, async () => { throw Error('PRIVATE'); }]) {
    const { child, writes } = fixture(t, { onPermission });
    const sent = once(child.stdin, 'data');
    child.stdout.write(line({ method: 'session/request_permission', id: 0, params: session }));
    await sent;
    assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'cancelled' } } }]);
  }
});

test('UTF-8 limits apply to individual frames, not coalesced chunks or split characters', async t => {
  const update = Buffer.from(line({ method: 'session/update', params: { text: '中文' } }));
  const { child, client, writes } = fixture(t, { maxFrameBytes: update.length - 1 });
  const init = client.initialize();
  const cut = update.indexOf('中') + 1;
  child.stdout.write(update.subarray(0, cut));
  child.stdout.write(Buffer.concat([update.subarray(cut), update, Buffer.from(line({ id: writes[0].id, result: {} }))]));
  assert.deepEqual(await init, {});
});

test('malformed JSON, oversized complete frames and tails close all pending work safely', async t => {
  for (const [chunks, code] of [[['{PRIVATE}\n'], 'ACP_INVALID_FRAME'], [['中'.repeat(6) + '\n'], 'ACP_FRAME_TOO_LARGE'],
    [['中'.repeat(5), '中'], 'ACP_FRAME_TOO_LARGE']]) {
    const { child, client, writes } = fixture(t, { maxFrameBytes: 16 });
    const init = client.initialize();
    for (const chunk of chunks) child.stdout.write(chunk);
    await assert.rejects(init, { code, message: code });
    await assert.rejects(client.newSession(session), { code });
    assert.equal(writes.length, 1);
  }
});

test('disconnect and dispose reject pending work, removing timers and listeners', async t => {
  for (const disconnect of [true, false]) {
    const { child, client } = fixture(t);
    const control = client.newSession(session);
    const prompt = client.prompt({ ...session, timeoutMs: 30000 });
    if (disconnect) child.emit('exit', 1);
    client.dispose(); client.dispose();
    const code = disconnect ? 'ACP_DISCONNECTED' : 'ACP_DISPOSED';
    await assert.rejects(control, { code });
    await assert.rejects(prompt, { code });
    assert.equal(child.stdout.listenerCount('data'), 0);
    assert.equal(child.listenerCount('exit'), 0);
    assert.equal(client.hasActivePrompt(), false);
  }
});

test('control timeout is bounded', async t => {
  const { client } = fixture(t, { controlTimeoutMs: 5 });
  await assert.rejects(client.initialize(), { code: 'ACP_CONTROL_TIMEOUT' });
});
