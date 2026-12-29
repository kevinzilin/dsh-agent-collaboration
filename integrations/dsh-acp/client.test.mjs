import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createAcpClient } from './client.mjs';
const fixture = fileURLToPath(new URL('./protocol-fixture.mjs', import.meta.url));
function client(t, mode) { const c = createAcpClient({ executable: process.execPath, args: [fixture, mode] }, { timeoutMs: 3000 }); t.after(() => c.dispose()); return c; }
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
