import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveTrace, readTrace } from './trace-store.mjs';

test('trace store round-trips exact scope and bounds reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-trace-'));
  try {
    const scope = { backend: 'codex', cwd: 'C:\\project', session: 'agy-default' };
    await saveTrace(scope, { traceAvailable: true, trace: [{ type: 'tool_call' }, { type: 'turn_result' }], summary: { eventCount: 2 } }, root);
    const value = await readTrace({ ...scope, action: 'trace', limit: 1 }, root);
    assert.equal(value.traceAvailable, true);
    assert.deepEqual(value.trace.events, [{ type: 'turn_result' }]);
    assert.equal(value.trace.hasMore, true);
    const missing = await readTrace({ backend: 'codex', cwd: 'C:\\other', session: 'agy-default', action: 'trace' }, root);
    assert.equal(missing.traceAvailable, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
