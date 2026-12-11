import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAcpClient } from './client.mjs';

test('unconfirmed process exit still settles unlimited pending prompt and private controls', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stdio = [child.stdin, child.stdout, null, new PassThrough()];
  child.kill = () => false;
  const client = createAcpClient({ control: {} }, { launchFactory: () => ({ child, diagnostics: () => ({}), dispose: async () => { throw Object.assign(new Error('exit not confirmed'), { code: 'DSH_ACP_CLEANUP_UNKNOWN' }); } }) });
  const prompt = client.request('session/prompt', { sessionId: 'native' }, { deadlineMs: 0 });
  const settled = assert.rejects(prompt, { code: 'DSH_ACP_CONTROL_UNKNOWN' });
  await assert.rejects(client.dispose(), { code: 'DSH_ACP_CLEANUP_UNKNOWN' });
  await settled;
  assert.equal(child.stdio[3].destroyed, true);
});
