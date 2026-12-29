import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createCollaborationService } from '../collab-core/index.mjs';
import { release } from './runtime-module-fixture.mjs';

async function wire(start, options, run) {
  const input = new PassThrough(), output = new PassThrough();
  const server = start({ input, output, ...options });
  let id = 0;
  try {
    await run(async (method, params) => {
      const reply = once(output, 'data', { signal: AbortSignal.timeout(5000) });
      input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const response = JSON.parse((await reply)[0]);
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    });
  } finally { await server.close(); }
}

test('native code is bound at MCP startup while policy is still checked on each use', async t => {
  const { root, load } = await release(t);
  const { loadNativeDshService } = await load('../../integrations/collaboration-mcp-core/native-dsh.mjs');
  await writeFile(join(root, 'integrations/dsh-acp/provider-patch.mjs'), "import './PRIVATE_absent.mjs';");
  const configPath = join(root, 'policy.json');
  await writeFile(configPath, '{}');
  const service = await loadNativeDshService({ root, configPath, factory: () => ({ authorize: id => id }) });
  assert.equal((await service.authorize({ cwd: root })).cwd, root);
  await writeFile(configPath, '{"revision":2}');
  await assert.rejects(service.authorize({ cwd: root }), { code: 'CONFIGURATION_MISMATCH' });
});

for (const [module, source, code] of [
  ['installed-policy', 'export function resolveInstalledPolicy() {}', 'RUNTIME_MODULE_MISMATCH'],
  ['provider-patch', "import './PRIVATE_absent.mjs';", 'RUNTIME_MODULE_LOAD_FAILED'],
]) test(`broken native ${module} leaves both standalone histories usable and reports safe MCP errors`, async t => {
  const { root, load } = await release(t);
  await writeFile(join(root, 'integrations/dsh-acp', module + '.mjs'), source);
  const { startCodexDshMcp } = await load('../../integrations/codex-dsh-mcp/server.mjs');
  const { startMcpServer } = await load('../../integrations/antigravity-codex-mcp/server.mjs');
  const { loadNativeDshService } = await load('../../integrations/collaboration-mcp-core/native-dsh.mjs');
  for (const [caller, start, backend, session] of [
    ['codex', startCodexDshMcp, 'antigravity', 'cdx-ag-test'],
    ['antigravity', startMcpServer, 'codex', 'agy-test'],
  ]) {
    const journal = join(root, caller);
    const jobs = createCollaborationService({ root: journal, trustedContext: { sourceBackend: caller, transport: 'acp' },
      execute: async () => ({ text: 'saved answer' }) });
    const native = () => loadNativeDshService({ root, caller, configPath: join(root, 'offline.json') });
    const options = { root: journal, serviceFactory: () => jobs, nativeServiceFactory: native, nativeFactory: native };
    try {
      const { jobId } = await jobs.send({ backend, cwd: root, session, requestId: 'prior', prompt: 'offline' });
      assert.equal((await jobs.wait(jobId, 5000)).job.state, 'completed');
      await wire(start, options, async rpc => {
        for (const [name, args] of [
          ['delegate_to_dsh', { prompt: 'offline', requestId: 'blocked' }],
          ['dsh_session', { action: 'configure', permissionMode: 'read-only' }],
        ]) {
          const reply = await rpc('tools/call', { name, arguments: { cwd: root, ...args } });
          assert.equal(reply.isError, true);
          assert.equal(JSON.parse(reply.content[0].text).code, code);
          assert.doesNotMatch(JSON.stringify(reply), /PRIVATE|file:|installed-policy|provider-patch/);
        }
      });
      await wire(start, { ...options, standalone: true }, async rpc => {
        assert.equal((await rpc('tools/list')).tools.some(t => t.name === 'delegate_to_dsh'), false);
        const history = await rpc('tools/call', { name: 'collab_app_snapshot', arguments: {} });
        assert.deepEqual(history.structuredContent.jobs.map(job => job.jobId), [jobId]);
        const result = await rpc('tools/call', { name: 'collab_result', arguments: { jobId } });
        assert.equal(result.structuredContent.result.answer, 'saved answer');
      });
    } finally { await jobs.close(); }
  }
});
