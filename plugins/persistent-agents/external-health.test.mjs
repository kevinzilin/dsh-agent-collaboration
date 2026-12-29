import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkExternalWorkspace, noMcp, protectedConfig, withExternalLaunch } from './external-health.mjs';
import { apply } from './index.js';
import { queryAccess } from '../../integrations/collaboration-mcp-core/access.mjs';
import { runCollaboration } from './collaboration-worker.mjs';
import { createRunnerExecutor } from '../../integrations/antigravity-codex-mcp/collaboration.mjs';
import { boundOperation, sendResult, workerFailure } from '../../integrations/codex-dsh-mcp/antigravity-worker.mjs';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';

const launcher = fileURLToPath(new URL('../../integrations/acpx/codex-launch.mjs', import.meta.url));
const lock = (_a, fn) => fn();
function health(value, failed = false) {
  const checkedAt = value?.checkedAt;
  assert.equal(new Date(checkedAt).toISOString(), checkedAt);
  assert.deepEqual(value, failed
    ? { status: 'runtime-error', code: 'EXTERNAL_LAUNCH_UNAVAILABLE', checkedAt, promptSubmitted: false }
    : { status: 'unchecked', code: 'EXTERNAL_PROBE_UNAVAILABLE', checkedAt });
}

async function fixture(t, backend) {
  const cwd = await mkdtemp(join(tmpdir(), 'external-health-'));
  t.after(async () => {
    assert.equal(dirname(cwd), tmpdir());
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const agy = join(cwd, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(agy, 'NOT AN EXECUTABLE', { mode: 0o700 });
  const argv = backend === 'codex' ? [process.execPath, launcher] : [agy, 'acp'];
  const input = { backend, cwd, action: 'send', session: 'demo', prompt: 'PRIVATE', requestId: 'offline', permissions: 'deny-all' };
  const calls = [];
  const deps = {
    resolveAgyLaunchPath: () => { calls.push('config'); return agy; },
    resolveCodexLaunchPaths: () => { calls.push('config'); return { codexPath:process.execPath }; },
  };
  const invoke = a => withExternalLaunch(a, cfg => {
    assert.deepEqual(cfg.agents[backend].argv, argv);
    calls.push('send');
    return {ok:true, text:'done', stopReason:'end_turn', recordId:'record', nativeSessionId:'native'};
  }, deps);
  return { input, calls, deps, invoke };
}

for (const backend of ['codex', 'antigravity']) {
  test(backend + ' checks only the selected backend and never claims command health', async t => {
    const { input, calls, deps, invoke } = await fixture(t, backend);
    health(await checkExternalWorkspace(input, deps));
    assert.deepEqual(calls, ['config']);
    for (const cwd of ['relative', noMcp, join(input.cwd, 'missing')]) health(await checkExternalWorkspace({ ...input, cwd }, deps), true);
    assert.deepEqual(calls, ['config']);
    if (backend === 'codex') deps.codexLauncher = join(input.cwd, 'untrusted.mjs');
    else deps.resolveAgyLaunchPath = () => process.execPath;
    health(await checkExternalWorkspace(input, deps), true);
    await assert.rejects(invoke(input), e => {
      health(e.details.workspaceHealth, true);
      assert.equal(e.code, 'CONFIGURATION_MISMATCH');
      return true;
    });
    assert.ok(calls.every(c => c === 'config'));
  });

  test(`DSH → ${backend}: launch-only evidence reaches the durable job, replay does not probe`, async t => {
    const { input, calls, invoke } = await fixture(t, backend);
    const root = join(input.cwd, 'jobs');
    const deps = { root, run: invoke, withSessionLock: lock };
    const result = await runCollaboration(input, deps);
    health(result.workspaceHealth);
    const stored = await createCollaborationReader({ root }).result(result.jobId);
    assert.equal(stored.state, 'completed');
    assert.deepEqual(stored.result.workspaceHealth, result.workspaceHealth);
    const replay = await runCollaboration(input, deps);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.workspaceHealth, result.workspaceHealth);
    assert.deepEqual(calls, ['config', 'send']);
  });
}

test('a dependency fault retains its safe code and independent launch evidence', async t => {
  const { input, deps, invoke, calls } = await fixture(t, 'codex');
  deps.resolveCodexLaunchPaths = () => { throw Object.assign(Error('PRIVATE'), {code:'RUNTIME_VERSION_UNSUPPORTED'}); };
  await assert.rejects(invoke(input), e => {
    assert.equal(e.code, 'RUNTIME_VERSION_UNSUPPORTED');
    health(e.details.workspaceHealth, true);
    assert.doesNotMatch(e.message + JSON.stringify(e), /PRIVATE/);
    return true;
  });
  assert.deepEqual(calls, []);
});

test('Antigravity → Codex: default and configured send cannot bypass a failed guard', async t => {
  const { input, calls, invoke, deps } = await fixture(t, 'codex');
  const execute = createRunnerExecutor({ run: invoke, withSessionLock: lock });
  const context = { signal: new AbortController().signal };
  health((await execute(input, context)).workspaceHealth);
  assert.deepEqual(calls, ['config', 'send']);
  calls.length = 0;
  deps.resolveCodexLaunchPaths = () => { throw Object.assign(Error('PRIVATE'), { stderr: 'PRIVATE' }); };
  for (const executionConfig of [undefined, { model: 'mock' }]) {
    await assert.rejects(execute({ ...input, executionConfig }, context), e => {
      assert.equal(e.code, 'EXTERNAL_LAUNCH_UNAVAILABLE');
      health(e.details.workspaceHealth, true);
      assert.doesNotMatch(JSON.stringify(e), /PRIVATE/);
      return true;
    });
  }
  assert.deepEqual(calls, []);
});

test('Codex → Antigravity: worker keeps bounded evidence without hiding task failure or uncertain outcomes', async t => {
  const key = 'DSH_COLLAB_CODEX_TO_AGY', previous = process.env[key];
  process.env[key] = '1';
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  const { input, deps, invoke } = await fixture(t, 'antigravity');
  input.session = 'cdx-ag-demo';
  const operation = () => boundOperation(input, join(input.cwd, 'bindings'), invoke);
  const result = await withExternalLaunch(input, operation, deps);
  const projected = sendResult({ ...result, text: '', taskFailure: 'PERMISSION_DENIED', workspaceHealth: { ...result.workspaceHealth, path: 'PRIVATE' } });
  assert.equal(projected.taskFailure, 'PERMISSION_DENIED');
  health(projected.workspaceHealth);
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE|recordId|nativeSessionId/);
  for (const code of ['CLEANUP_FAILED','CLEANUP_TIMEOUT']) {
    const frame=workerFailure({code,details:{cleanupErrors:[{message:'PRIVATE'}]}});
    assert.equal(frame.error,code);
    assert.doesNotMatch(JSON.stringify(frame),/PRIVATE/);
  }
  for (const details of [{ detailCode: 'QUEUE_ACK_MISSING' }, { cleanupErrors: ['PRIVATE'] }]) {
    const error = Object.assign(Error('PRIVATE'), { code: 'RUNTIME', details });
    await assert.rejects(withExternalLaunch(input, () => { throw error; }, deps), e => {
      assert.equal(e, error);
      const frame = workerFailure(e);
      assert.equal(frame.error, 'SESSION_OUTCOME_UNKNOWN');
      health(frame.details.workspaceHealth);
      assert.doesNotMatch(JSON.stringify(frame), /PRIVATE/);
      return true;
    });
  }
});

test('abort during admission cannot create a session or turn into launch rejection', async t => {
  const { input, deps, calls } = await fixture(t, 'codex');
  const controller = new AbortController();
  input.signal = controller.signal;
  const execute = deps.resolveCodexLaunchPaths;
  deps.resolveCodexLaunchPaths = () => { controller.abort(); return execute(); };
  await assert.rejects(withExternalLaunch(input, () => assert.fail('blocked'), deps), { code:'ABORTED' });
  assert.deepEqual(calls, ['config']);
});

test('registered DSH check uses the configured worker executable; tool input cannot select a program', async t => {
  const { input, deps } = await fixture(t, 'codex');
  const node = join(input.cwd, process.platform === 'win32' ? 'node.exe' : 'node');
  await writeFile(node, 'offline fake worker', { mode: 0o700 });
  assert.deepEqual((await protectedConfig({ ...input, node })).agents.codex.argv, [process.execPath, launcher]);
  assert.deepEqual((await protectedConfig(input, {node})).agents.codex.argv, [node, launcher]);
  await assert.rejects(protectedConfig(input, {node:join(input.cwd,'other.exe')}), {code:'CONFIGURATION_MISMATCH'});
  const tools = new Map();
  await apply({ tools: { register: tool => tools.set(tool.name, tool) }, subagents: { registerProvider() {} } },
    { runtimeDir: input.cwd, node }, { defineTool: tool => tool, subprocessRunHandle: x => x, accessDeps: {
      projectAccess: ({ cwd }) => ({ cwd }),
      externalCheck: (args, options) => checkExternalWorkspace(args, { ...deps, ...options }),
    } });
  const check = tools.get('collab_check_workspace');
  const args = { cwd: input.cwd, backend: input.backend }, exec = { agent: {}, signal: new AbortController().signal };
  await assert.rejects(check.execute({ ...args, node: process.execPath }, exec), { code: 'INVALID_INPUT' });
  health((await check.execute(args, exec)).workspaceHealth);
  await rm(node);
  health((await check.execute(args, exec)).workspaceHealth, true);
  health(await checkExternalWorkspace(input, { ...deps, node: 'relative' }), true);
});

for (const source of ['codex', 'antigravity']) test(`${source} MCP checks external launch with its own executable`, async t => {
  const backend = source === 'codex' ? 'antigravity' : 'codex';
  const { input, calls, deps } = await fixture(t, backend);
  const result = await queryAccess(source, 'collab_check_workspace', { backend, cwd: input.cwd }, {
    projectAccess: ({ cwd }) => ({ cwd }),
    externalCheck: (args, options) => checkExternalWorkspace(args, { ...deps, ...options }),
  });
  health(result.workspaceHealth);
  assert.deepEqual(calls, ['config']);
});

test('adapter-supplied health is not evidence, even on frozen errors; nested real rejection survives', async t => {
  const { input, deps } = await fixture(t, 'codex');
  const fake = { status: 'healthy', promptSubmitted: false, path: 'PRIVATE' };
  const perform = fn => withExternalLaunch(input, fn, deps);
  health((await perform(() => ({ ok: true, workspaceHealth: fake }))).workspaceHealth);
  for (const frozen of [false, true]) {
    const problem = Object.assign(Error('failed'), { code: 'RUNTIME', details: { workspaceHealth: fake, detailCode: 'QUEUE_ACK_MISSING' } });
    if (frozen) Object.freeze(problem);
    await assert.rejects(perform(() => { throw problem; }), e => {
      assert.equal(e.code, 'RUNTIME');
      assert.equal(workerFailure(e).error, 'SESSION_OUTCOME_UNKNOWN');
      health(e.details.workspaceHealth);
      return true;
    });
  }
  await assert.rejects(perform(() => withExternalLaunch({ ...input, cwd: noMcp }, () => assert.fail('blocked'), deps)), e => {
    health(workerFailure(e).details.workspaceHealth, true);
    return true;
  });
});
