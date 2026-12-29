import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { apply } from './index.js';
import { handleCollaborationRequest, runCollaboration } from './collaboration-worker.mjs';
import { run } from './runner.mjs';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';
import { createMonitorWorker } from '../collaboration-monitor/worker-client.mjs';

const sendTool = 'external_subagent_send';
const task = { backend: 'codex', description: 'Review', prompt: 'Review this change.' };
const exec = { agent: { model: 'desktop-only' }, signal: new AbortController().signal };
const directLock = (_args, fn) => fn();

// Use the registered tool and provider, intercepting only the DSH services and child I/O.
async function plugin(projectAccess) {
  const tools = new Map(), activations = [], lines = [];
  let provider;
  const cwd = resolve('.');
  await apply({
    tools: { register: tool => tools.set(tool.name, tool) },
    workingDirectory: { ensure: async () => cwd },
    subagents: {
      registerProvider: value => { provider = value; },
      async startActivation(spec) {
        activations.push(spec);
        assert.equal(spec.provider, provider.name);
        const handle = await provider.start(spec);
        assert.equal((await handle.result).stopReason, 'completed');
        return { name: 'task-1' };
      },
    },
    subprocess: { spawn({ argv }) {
      assert.equal(basename(argv[1]), 'collaboration-worker.mjs');
      return { stdin: { write: line => lines.push(line) }, done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: '{"ok":true}', lossy: false }) } } };
    } },
  }, { runtimeDir: cwd, node: process.execPath }, { defineTool: tool => tool, subprocessRunHandle: spec => spec, accessDeps: { projectAccess } });
  return { tools, activations, lines };
}

test('DSH access tools use the host parameter DSL and enforce inspection bounds at execution', async () => {
  const { tools } = await plugin();
  for (const name of ['collab_access', 'collab_inspect', 'collab_check_workspace']) {
    const { parameters } = tools.get(name);
    assert.equal(parameters.cwd.required, true);
    assert.equal(parameters.backend.required, true);
    assert.deepEqual(parameters.backend.enum, ['codex', 'antigravity']);
  }
  const inspect = tools.get('collab_inspect');
  const { operation, path, limit } = inspect.parameters;
  assert.equal(operation.required, true);
  assert.equal(Object.hasOwn(path, 'required'), false);
  assert.deepEqual(Object.keys(limit).sort(), ['description', 'type']);
  assert.equal(limit.type, 'integer');
  assert.match(limit.description, /1\.\.100/);
  for (const value of [0, 101]) {
    await assert.rejects(inspect.execute({ cwd: resolve('.'), backend: 'codex', operation: 'list', limit: value }, exec),
      { code: 'INVALID_INPUT' });
  }
});

async function temporaryRoot(t) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'dsh-send-choice-'));
  assert.equal(dirname(root), parent);
  assert.ok(basename(root).startsWith('dsh-send-choice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('a DSH parent dispatch is discoverable across folders only by its own sidebar, without exporting the parent ID', async t => {
  const { tools, lines, activations } = await plugin(), root = await temporaryRoot(t);
  const worker = createMonitorWorker({ root });
  try {
    const projects = [join(root, 'one'), join(root, 'two')];
    const parents = ['PRIVATE-one', 'PRIVATE-two'];
    for (const [i, cwd] of projects.entries()) {
      await mkdir(cwd);
      const tool = tools.get(sendTool);
      assert.equal(tool.parameters.hostSessionId, undefined);
      await tool.execute({ ...task, cwd, backend: i ? 'antigravity' : 'codex', hostSessionId: 'spoof' },
        { ...exec, agent: { id: parents[i] } });
      assert.equal(activations[i].agentOptions.hostSessionId, undefined);
      assert.equal(JSON.parse(lines[i]).hostSessionId, parents[i]);
      let result;
      assert.equal(await handleCollaborationRequest(lines[i], {
        runCollaboration: input => runCollaboration(input, { root, withSessionLock: directLock, run: async args => {
          assert.equal(args.hostSessionId, undefined);
          return { ok: true, text: 'done' };
        } }),
        write: frame => { result = frame; },
      }), true);
      assert.equal(result.jobState, 'completed');
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE-|hostSessionId/);
      assert.doesNotMatch(await readFile(join(root, 'jobs', result.jobId + '.jsonl'), 'utf8'), /PRIVATE-/);
    }
    for (const [i, hostSessionId] of [...parents, 'spoof', undefined].entries()) {
      const response = await worker.request('list', { hostSessionId, cwd: root });
      assert.equal(response.ok, true);
      assert.deepEqual(response.value.jobs, []);
      assert.equal(response.value.dispatchProject, projects[i]);
      assert.doesNotMatch(JSON.stringify(response), /PRIVATE-|hostSessionId/);
    }
    const listing = await worker.request('list', { hostSessionId: parents[0], cwd: projects[0] });
    assert.equal(listing.value.jobs.length, 1);
    assert.doesNotMatch(JSON.stringify(listing), /PRIVATE-|hostSessionId/);
  } finally { await worker.dispose(); }
});

test('DSH records the resolved calling request including adapter defaults, never a pending selection or private config', async t => {
  const { tools, lines } = await plugin(), root = await temporaryRoot(t);
  const sender = { model:'controller', reasoningEffort:'high' };
  await tools.get(sendTool).execute({ ...task, sender: { model:'spoof' } },
    { ...exec, agent: {
      session: { requestHeader: () => ({ config: { ...sender, provider:'PRIVATE_ROUTE', maxTokens: 4000 }, adapterDefaults: { reasoningEffort: true } }) },
      model: { current: () => ({ model:'next' }) },
    } });
  const wire = JSON.parse(lines[0]);
  assert.deepEqual(wire.sender, sender);
  const result = await runCollaboration(wire, { root, withSessionLock: directLock, run: async args => {
    assert.equal(args.sender, undefined);
    return { ok:true, text:'done', reportedSelection: { model:'executor' } };
  } });
  assert.deepEqual((await createCollaborationReader({ root }).status(result.jobId)).turnModels, { sender, reported:{ model:'executor' } });
});

test('DSH keeps a recorded model without borrowing the next effort, and uses host selection only before a request header', async () => {
  const { tools, lines } = await plugin();
  const selected = { model: 'selected', reasoningEffort: 'low' };
  for (const header of [{ config: { model: 'used' } }, { config: { model: 'C:/private/model', reasoningEffort: '/private/effort' } }, undefined]) {
    await tools.get(sendTool).execute(task, { ...exec, agent: {
      session: { requestHeader: () => header },
      model: { current: () => ({ ...selected, provider: 'PRIVATE_ROUTE' }) },
    } });
  }
  assert.deepEqual(lines.map(line => JSON.parse(line).sender), [{ model: 'used' }, undefined, selected]);
  assert.doesNotMatch(lines.join(''), /PRIVATE_ROUTE|C:\/private\/model|\/private\/effort/);
});

for (const backend of ['codex', 'antigravity']) test(`DSH carries independent ${backend} choices through provider JSON, core admission and runner dispatch`, async t => {
  const { tools, activations, lines } = await plugin();
  const root = await temporaryRoot(t);
  const seen = [];
  const agy = join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(agy, '', {mode:0o700});
  const deps = { root, withSessionLock: directLock,
    run: args => run(args, undefined, {
      resolveAgyLaunchPath: () => agy,
      resolveCodexLaunchPaths: () => ({codexPath:process.execPath}),
      lifecycle: {sendTurn: options => { seen.push(options); return { ok:true, text:'done' }; }},
      saveTrace: () => assert.fail('no user traces'),
    }),
  };
  for (const [i, access] of ['read', 'review'].entries()) {
    const tool = tools.get(sendTool);
    for (const field of ['model', 'reasoning_effort']) {
      assert.equal(tool.parameters[field].type, 'string');
      assert.notEqual(tool.parameters[field].required, true);
      assert.doesNotMatch(tool.parameters[field].description, /Codex only/i);
    }
    const session = `review-${i}`;
    const executionConfig = { model: `native/model-${i}`, reasoningEffort: i ? 'high' : 'low' };
    const result = await tool.execute({ ...task, backend, session, access, model: executionConfig.model,
      reasoning_effort: executionConfig.reasoningEffort }, exec);
    assert.deepEqual(result, { kind: 'activation', name: 'task-1' });
    assert.deepEqual(activations[i].agentOptions, { backend, session, autoEnsure: true, permissions: 'approve-reads', timeout: 180, executionConfig });
    const frames = [];
    assert.equal(await handleCollaborationRequest(lines[i], {
      runCollaboration: args => runCollaboration(args, deps), write: frame => frames.push(frame),
    }), true);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].jobState, 'completed');
    assert.equal(seen[i].backend, backend);
    assert.deepEqual(seen[i].executionConfig, executionConfig);
    assert.equal(seen[i].requestId, frames[0].requestId);
    assert.equal(seen[i].permissions, 'approve-reads');
    assert.equal(seen[i].session, session);
  }
});

test('DSH can fill every declared send field without conflicting approvals or a blank model override', async () => {
  const { tools, lines } = await plugin();
  const tool = tools.get(sendTool);
  for (const backend of ['codex', 'antigravity']) {
    const filled = { ...task, backend, session: 'read-check', cwd: resolve('.'), model: '', reasoning_effort: '', access: 'read', timeout: 180 };
    assert.deepEqual(Object.keys(tool.parameters).sort(), Object.keys(filled).sort());
    for (const [patch, expected] of [[{}, undefined], [{model:'native'}, {model:'native'}], [{reasoning_effort:'high'}, {reasoningEffort:'high'}]]) {
      await tool.execute({...filled, ...patch}, exec);
      const wire = JSON.parse(lines.at(-1));
      assert.equal(wire.permissions, 'approve-reads');
      assert.deepEqual(wire.executionConfig, expected);
    }
  }
});

test('DSH send requires the matching grant before enabling either elevated access level', async () => {
  const grants = { develop: false, full: false };
  const { tools, activations } = await plugin(async () => grants);
  const tool = tools.get(sendTool);
  for (const [access, permissions] of [['develop','approve-writes'], ['full','approve-all']]) {
    const input = {...task, access, cwd:resolve('.'), model:'', reasoning_effort:''};
    const count = activations.length;
    await assert.rejects(tool.execute(input,exec), {code:'PROJECT_ACCESS_DENIED'});
    assert.equal(activations.length, count);
    grants[access] = true;
    await tool.execute(input,exec);
    assert.equal(activations.at(-1).agentOptions.permissions, permissions);
    grants[access] = false;
  }
});

test('single overrides stay sparse; omitted options retain read defaults for either backend', async () => {
  const { tools, lines } = await plugin();
  const tool = tools.get(sendTool);
  for (const backend of ['codex', 'antigravity']) {
    await tool.execute({ ...task, backend, model: 'native' }, exec);
    assert.deepEqual(JSON.parse(lines.at(-1)).executionConfig, { model: 'native' });
    await tool.execute({ ...task, backend, reasoning_effort: 'high' }, exec);
    assert.deepEqual(JSON.parse(lines.at(-1)).executionConfig, { reasoningEffort: 'high' });
    await tool.execute({ ...task, backend }, exec);
    const wire = JSON.parse(lines.at(-1));
    assert.equal(wire.backend, backend);
    assert.equal(wire.session, 'default');
    assert.equal(wire.permissions, 'approve-reads');
    assert.equal(wire.autoEnsure, true);
    for (const field of ['model', 'reasoning_effort', 'executionConfig']) assert.equal(Object.hasOwn(wire, field), false);
  }
});

test('unsupported backend and malformed choices fail before any activation', async () => {
  const { tools, activations } = await plugin();
  for (const field of ['model', 'reasoning_effort']) {
    await assert.rejects(tools.get(sendTool).execute({ ...task, backend: 'unknown', [field]: 'native' }, exec), {code:'INVALID_INPUT'});
    for (const value of [null, 1, [], {}, ' ', ' padded', '--option', 'x\nline', 'x\x7f', 'x'.repeat(257)]) {
      for (const backend of ['codex', 'antigravity']) {
        await assert.rejects(tools.get(sendTool).execute({ ...task, backend, [field]: value }, exec), /Invalid/);
      }
    }
  }
  for (const patch of [{ executionConfig: { model: 'native' } }, { reasoningEffort: 'high' }, { effort: 'high' }]) {
    await assert.rejects(tools.get(sendTool).execute({ ...task, ...patch }, exec), /reasoning_effort/);
  }
  assert.equal(activations.length, 0);
});

const request = { action: 'send', backend: 'codex', cwd: resolve('.'), session: 'review', prompt: task.prompt,
  requestId: 'choice-1', executionConfig: { model: 'native', reasoningEffort: 'high' } };

test('worker rejects non-wire fields and invalid configurations before dispatch', async () => {
  let calls = 0;
  for (const patch of [{ backend: 'unknown' }, { reasoningEffort: 'high' }, { model: 'native' }, { argv: [] },
    { permissions: 'unsafe' }, { signal: {} }, { stream: true }, { onEvents: null }, { onEvent: {} },
    ...[{}, null, [], { model: 5 }, { model: '\n' }, { reasoning_effort: 'high' }, { model: 'ok', permissions: 'approve-all' }]
      .map(executionConfig => ({ executionConfig }))]) {
    const frames = [];
    assert.equal(await handleCollaborationRequest(JSON.stringify({ ...request, ...patch }), {
      runCollaboration: async () => { calls++; }, write: frame => frames.push(frame),
    }), false);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].ok, false);
  }
  assert.equal(calls, 0);
});

test('same request replays only the same choice; changed model, effort or omission conflicts without execution', async t => {
  let calls = 0;
  const root = await temporaryRoot(t);
  const deps = { root, withSessionLock: directLock, run: async () => { calls++; return { ok: true, text: 'done' }; } };
  const first = await runCollaboration(request, deps);
  const replay = await runCollaboration({ ...request, executionConfig: { reasoningEffort: 'high', model: 'native' } }, deps);
  assert.equal(replay.jobId, first.jobId);
  assert.equal(replay.replayed, true);
  for (const executionConfig of [undefined, { model: 'different', reasoningEffort: 'high' }, { model: 'native', reasoningEffort: 'low' }]) {
    await assert.rejects(runCollaboration({ ...request, executionConfig }, deps), { code: 'REQUEST_CONFLICT' });
  }
  assert.equal(calls, 1);
});

test('explicit approve-all uses metadata admission and the locked runner with the requested configuration', async t => {
  const root = await temporaryRoot(t);
  let locked = false;
  const result = await runCollaboration({ ...request, permissions: 'approve-all' }, {
    root,
    authorizeFullApproval: async (cwd, target) => {
      assert.equal(locked, true);
      assert.equal(cwd, request.cwd);
      assert.equal(target, request.backend);
    },
    withSessionLock: (_args, fn) => { locked = true; return fn(); },
    run: async args => {
      assert.equal(locked, true);
      assert.equal(args.permissions, 'approve-all');
      assert.deepEqual(args.executionConfig, request.executionConfig);
      return { ok: true };
    },
  });
  assert.ok(result.monitorUnavailable);
  assert.equal(result.metadataOnly, true);
  assert.equal(result.jobState, 'completed');
});
