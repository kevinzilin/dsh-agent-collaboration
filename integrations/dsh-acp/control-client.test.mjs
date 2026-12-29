import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { spawn } from 'node:child_process';
import { createControlClient } from './control-client.mjs';
function fixture(reply) {
  return new Duplex({ read() {}, write(data, _encoding, done) { const request = JSON.parse(data); queueMicrotask(() => { const response = reply(request); if (response) this.push(JSON.stringify(response) + '\n'); }); done(); } });
}
test('real child private descriptor request settles before deadline', async () => {
  const code = `const s=new(require('node:net').Socket)({fd:3,readable:true,writable:true});s.on('data',d=>{const r=JSON.parse(d);s.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{sessionId:'fixture',cwd:'fixture',permissionMode:'workspace-write',sandboxMode:'workspace-write',approvalPolicy:'ask'}})+'\\n');});`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'ignore', 'ignore', process.platform === 'win32' ? 'overlapped' : 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const client = createControlClient(child.stdio[3], { timeoutMs: 3000 });
  try { assert.equal((await client.request('bind', { sessionId: 'fixture' })).permissionMode, 'workspace-write'); }
  finally { client.dispose(); child.kill(); await exited; }
});
test('private control request settles and discards raw native error messages', async () => {
  const stream = fixture(r => r.method === 'get' ? { jsonrpc: '2.0', id: r.id, result: { permissionMode: 'read-only' } } : { jsonrpc: '2.0', id: r.id, error: { code: 'DSH_ACP_CONTROL_DENIED', message: 'SECRET_RAW' } });
  const client = createControlClient(stream);
  assert.deepEqual(await client.request('get', { sessionId: 's', cwd: 'project' }), { permissionMode: 'read-only' });
  await assert.rejects(client.request('configure', {}), e => e.code === 'DSH_ACP_CONTROL_DENIED' && !e.message.includes('SECRET_RAW'));
  client.dispose();
});
test('private pipe accepts coalesced replies and rejects an oversized frame or unfinished tail', async () => {
  for (const suffix of ['\n', '']) {
    const stream = fixture(() => {}), client = createControlClient(stream);
    const reply = id => JSON.stringify({ jsonrpc: '2.0', id, result: '界'.repeat(12000) });
    const replies = [client.request('get', {}), client.request('get', {})];
    const third = client.request('get', {});
    stream.emit('data', reply(1) + '\n' + reply(2) + '\n' + reply(3).slice(0, -2));
    assert.deepEqual((await Promise.all(replies)).map(x => x.length), [12000, 12000]);
    stream.emit('data', '界'.repeat(10000) + '"}' + suffix);
    await assert.rejects(third, { code: 'DSH_ACP_CONTROL_UNKNOWN' });
    assert.equal(client.diagnostics().closed, true);
    client.dispose();
  }
});
test('control timeout becomes unknown and closes shared native connection without retry', async () => {
  let writes = 0, fatals = 0;
  const client = createControlClient(fixture(() => { writes++; }), { timeoutMs: 10, onFatal() { fatals++; } });
  await assert.rejects(client.request('configure', {}), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
  await assert.rejects(client.request('configure', {}), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
  assert.equal(client.diagnostics().stopReason, 'timeout');
  assert.equal(writes, 1); assert.equal(fatals, 1); client.dispose();
});
