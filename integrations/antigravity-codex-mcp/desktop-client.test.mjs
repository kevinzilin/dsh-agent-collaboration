import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDesktopClient } from './desktop-client.mjs';
const pairingId = '11111111-2222-4333-8444-555555555555';
async function fixture(t, patch = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pair-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pair = { grantId: pairingId, hostInstanceId: 'host1', clientId: 'antigravity', expiresAt: Date.now() + 60000, token: 'a'.repeat(43), url: 'http://127.0.0.1:12345', ...patch };
  await writeFile(join(root, `${pairingId}.json`), JSON.stringify(pair));
  return { root, pair };
}
test('client reads only owner pairing and forwards fixed local scope without exposing bearer', async t => {
  const { root, pair } = await fixture(t); const calls = [];
  const client = createDesktopClient({ root, fetchImpl: async (url, options) => { calls.push({ url, options }); return { ok: true, text: async () => JSON.stringify({ accepted: true, jobId: 'j1' }) }; } });
  const result = await client('send', { pairingId, requestId: 'r1', prompt: 'read only' });
  assert.equal(result.jobId, 'j1'); assert.ok(!JSON.stringify(result).includes(pair.token));
  assert.equal(calls[0].url.href, 'http://127.0.0.1:12345/collaboration/send');
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0].options.body), { hostInstanceId: 'host1', clientId: 'antigravity', requestId: 'r1', prompt: 'read only' });
  for (const args of [{ pairingId: '../secret' }, { pairingId, jobId: 'j1', url: 'http://evil' }, { pairingId, jobId: 'j1', token: 'x' }]) await assert.rejects(client('status', args), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 1);
});
test('expired or remote pairing never causes network access', async t => {
  for (const patch of [{ url: 'http://evil.example:12345' }, { url: 'http://127.0.0.1:12345/secret' }, { expiresAt: 1 }, { clientId: 'other' }, { token: 'invalid' }]) {
    const { root } = await fixture(t, patch); let called = false;
    const client = createDesktopClient({ root, fetchImpl: async () => { called = true; } });
    await assert.rejects(client('status', { pairingId, jobId: 'j1' }), { code: 'PAIRING_UNAVAILABLE' });
    assert.equal(called, false);
  }
});
test('authorization and unresolved errors describe scope rather than default-only access without raw leaks', async t => {
  const { root, pair } = await fixture(t, { schemaVersion: 2, kind: 'workspace-create' });
  for (const code of ['MODEL_NOT_ALLOWED', 'SESSION_BUSY']) {
    let count = 0;
    const client = createDesktopClient({ root, fetchImpl: async () => { count++; return { ok: false, text: async () => JSON.stringify({ error: { code, message: pair.token + ' raw-upstream-secret' } }) }; } });
    await assert.rejects(client('setModel', { pairingId, childHandle: 'child-fixture', model: { provider: 'fixture', model: 'a', reasoningEffort: 'high' } }), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /raw-upstream-secret/); assert.ok(!error.message.includes(pair.token));
      assert.match(error.message, code === 'MODEL_NOT_ALLOWED' ? /starting point, not the full allowed range/ : /unresolved job/);
      return true;
    });
    assert.equal(count, 1);
  }
});
test('timeout/network error never retries or leaks transport details', async t => {
  const { root, pair } = await fixture(t); let count = 0;
  const client = createDesktopClient({ root, fetchImpl: async () => { count++; throw new Error(pair.token); } });
  await assert.rejects(client('send', { pairingId, requestId: 'r1', prompt: 'hello' }), e => e.code === 'BRIDGE_CONNECTION_LOST' && !e.message.includes(pair.token));
  assert.equal(count, 1);
});
