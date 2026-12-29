import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService } from '../collab-core/index.mjs';
import { codexNativeTools, createNativeDshTools, nativeDshTools } from './native-dsh.mjs';

test('only Antigravity advertises background wakeup for native DSH jobs', () => {
  const description = tools => tools.find(tool => tool.name === 'delegate_to_dsh').description;
  assert.match(description(nativeDshTools), /background command.*wait-jobs\.mjs.*collab_result/);
  assert.doesNotMatch(description(codexNativeTools), /Antigravity wakes/);
});

for (const [caller, tools, prefix] of [['antigravity', nativeDshTools, 'agy'], ['codex', codexNativeTools, 'cdx']]) {
  test(`${caller} submits native settings with the durable job, not a separate configure or prompt instruction`, async t => {
    const schema = tools.find(tool => tool.name === 'delegate_to_dsh').inputSchema;
    for (const key of ['model', 'reasoningEffort', 'permissionMode']) {
      assert.equal(schema.properties[key].type, 'string');
      assert.ok(!schema.required.includes(key));
    }
    const cwd = await mkdtemp(join(tmpdir(), 'native-dsh-mcp-'));
    const executions = [], configs = [];
    const jobs = createCollaborationService({ root: join(cwd, 'jobs'), trustedContext: { sourceBackend: caller, transport: 'acp' },
      execute: async request => { executions.push(request); return { text: 'ok' }; } });
    t.after(async () => { await jobs.close(); await rm(cwd, { recursive: true, force: true }); });
    const id = { cwd, session: `${prefix}-review`, ...(caller === 'codex' ? { namespace: 'codex' } : {}) };
    const adapter = {
      async authorize(input) { assert.deepEqual(input, id); return input; },
      async configure(input) { configs.push(input); return { state: 'idle' }; },
    };
    const call = createNativeDshTools({ caller, native: async () => adapter, service: async () => jobs });
    const input = { cwd, session: 'review', requestId: 'one', prompt: 'review this' };
    const options = { model: 'opaque/native', reasoningEffort: 'high', permissionMode: 'read-only' };
    const task = await call('delegate_to_dsh', { ...input, ...options });
    assert.equal((await jobs.wait(task.jobId, 5000)).job.state, 'completed');
    assert.equal((await call('delegate_to_dsh', { ...input, ...options })).jobId, task.jobId);
    await assert.rejects(call('delegate_to_dsh', { ...input, ...options, reasoningEffort: 'low' }), { code: 'REQUEST_CONFLICT' });
    for (const [requestId, settings] of [['two', { reasoningEffort: 'low' }], ['three', { model: 'plain' }], ['four', {}], ['five', { access: 'develop' }], ['six', { access: 'review' }]]) {
      const next = await call('delegate_to_dsh', { ...input, requestId, ...settings });
      assert.equal((await jobs.wait(next.jobId, 5000)).job.state, 'completed');
    }
    assert.deepEqual(executions.map(x => x.executionConfig), [options, { reasoningEffort: 'low' }, { model: 'plain' }, undefined,
      { permissionMode: 'workspace-write' }, { permissionMode: 'read-only' }]);
    assert.ok(executions.every(x => x.session === id.session && x.prompt === input.prompt && x.permissions === 'deny-all'));
    assert.equal(configs.length, 0);
    await call('dsh_session', { cwd, session: 'review', action: 'configure', ...options });
    assert.deepEqual(configs, [{ ...id, ...options }]);
    for (const extra of [{ model: ' ' }, { reasoningEffort: '\nhigh' }, { reasoningEffort: 1 }, { model: 'x'.repeat(257) }, { executionConfig: options }, { namespace: 'other' }, { permissionMode: 'unexpected-mode' }])
      await assert.rejects(call('delegate_to_dsh', { ...input, ...extra }), { code: 'INVALID_INPUT' });
    const full = await call('delegate_to_dsh', { ...input, requestId: 'seven', access: 'full' });
    assert.equal((await jobs.wait(full.jobId, 5000)).job.state, 'completed');
    assert.deepEqual(executions.at(-1).executionConfig, { permissionMode: 'danger-full-access' });
  });
}
