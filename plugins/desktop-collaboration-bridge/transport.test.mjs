import test from 'node:test';
import assert from 'node:assert/strict';
import { createGrantRegistry } from './grants.mjs';
import { createBridgeDispatcher, startBridgeListener } from './transport.mjs';
test('dispatcher pins registry session and never accepts arbitrary RPC/session or approval fields', async () => {
  const grants = createGrantRegistry({ hostInstanceId: 'host1' });
  const pair = grants.issue({ owner: true }, { sessionId: 'session1', clientId: 'antigravity', confirmed: true });
  const calls = [];
  const dispatch = createBridgeDispatcher({ grants, adapter: { invoke: async input => { calls.push(input); return { accepted: true, jobId: 'j1' }; } } });
  const request = { remoteAddress: '127.0.0.1', host: '127.0.0.1:1', expectedHost: '127.0.0.1:1', method: 'POST', url: '/collaboration/send', authorization: `Bearer ${pair.token}` };
  const body = { hostInstanceId: 'host1', clientId: 'antigravity', requestId: 'r1', prompt: 'read only' };
  await assert.rejects(dispatch(request, JSON.stringify({ ...body, clientId: 'codex' })), { code: 'UNAUTHORIZED' });
  assert.equal((await dispatch(request, JSON.stringify(body))).accepted, true);
  assert.equal(calls[0].grant.sessionId, 'session1');
  assert.equal(calls[0].args.prompt, 'read only');
  assert.ok(!JSON.stringify(calls[0]).includes(pair.token));
  for (const patch of [{ sessionId: 'other' }, { principal: { owner: true } }, { mode: 'steer' }, { permissions: 'approve-all' }, { clientId: 'other' }]) await assert.rejects(dispatch(request, JSON.stringify({ ...body, ...patch })));
  assert.equal(calls.length, 1);
  grants.revoke({ owner: true }, pair.grantId);
  await assert.rejects(dispatch(request, JSON.stringify(body)), { code: 'UNAUTHORIZED' });
});
test('dispatcher rejects invalid envelopes before consuming the stream and bounds the actual body', async () => {
  const dispatch = createBridgeDispatcher({ grants: {}, adapter: { invoke: assert.fail } });
  const request = { remoteAddress: '127.0.0.1', host: 'localhost', expectedHost: 'localhost', method: 'POST', url: '/collaboration/create', authorization: 'Bearer ' + 'a'.repeat(43) };
  let reads = 0;
  const stream = { headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { reads++; yield Buffer.from('{'); } };
  for (const [patch, code] of [
    [{ origin: 'null' }, 'FORBIDDEN'], [{ host: 'other' }, 'FORBIDDEN'], [{ remoteAddress: '192.0.2.1' }, 'FORBIDDEN'],
    [{ method: 'GET' }, 'NOT_FOUND'], [{ url: '/collaboration/create?x=1' }, 'NOT_FOUND'], [{ authorization: '' }, 'UNAUTHORIZED'],
  ]) await assert.rejects(dispatch({ ...request, ...patch }, stream), { code });
  assert.equal(reads, 0);
  await assert.rejects(dispatch(request, stream), { code: 'INVALID_BODY' });
  assert.equal(reads, 1);
  await assert.rejects(dispatch(request, '{}'.padEnd(256 * 1024 + 1)), { code: 'INVALID_BODY' });
});
test('listener binds loopback, gates origin/token, hides backend errors and cleans up', async t => {
  const grants = createGrantRegistry({ hostInstanceId: 'host1' });
  const pair = grants.issue({ owner: true }, { sessionId: 's1', clientId: 'codex', confirmed: true });
  const listener = await startBridgeListener({ grants, adapter: { invoke: async () => { throw new Error('PRIVATE_BACKEND_DETAIL'); } } });
  t.after(() => listener.close());
  assert.match(listener.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pair.token}` }, body: JSON.stringify({ hostInstanceId: 'host1', clientId: 'codex', requestId: 'r1', prompt: 'test' }) };
  const invalid = await fetch(listener.url + '/collaboration/send', { ...init, headers: { ...init.headers, Origin: 'null' } });
  assert.equal(invalid.status, 403);
  const result = await fetch(listener.url + '/collaboration/send', init);
  assert.equal(result.status, 409);
  const text = await result.text();
  assert.ok(!text.includes('PRIVATE_BACKEND_DETAIL'));
  assert.equal(JSON.parse(text).error.code, 'BRIDGE_FAILED');
});
