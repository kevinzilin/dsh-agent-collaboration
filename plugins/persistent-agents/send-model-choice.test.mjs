import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { apply } from './index.js';
import { handleCollaborationRequest, runCollaboration } from './collaboration-worker.mjs';
import { run } from './runner.mjs';

const aliases = ['external_subagent_send', 'external_session_send'];
const task = { backend: 'codex', description: 'Review', prompt: 'Review this change.' };
const exec = { agent: { model: 'desktop-only' }, signal: new AbortController().signal };
const directLock = (_args, fn) => fn();

// Use the registered tool and provider, intercepting only the DSH services and child I/O.
async function plugin() {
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
  }, { runtimeDir: cwd, node: process.execPath }, { defineTool: tool => tool, subprocessRunHandle: spec => spec });
  return { tools, activations, lines };
}

async function temporaryRoot(t) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'dsh-send-choice-'));
  assert.equal(dirname(root), parent);
  assert.ok(basename(root).startsWith('dsh-send-choice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('both tools carry independent Codex choices through provider JSON, core admission and runner dispatch', async t => {
  const { tools, activations, lines } = await plugin();
  const root = await temporaryRoot(t);
  const seen = [];
  const deps = { root, withSessionLock: directLock,
    run: args => run(args, async argv => {
      assert.deepEqual(argv.slice(-2), ['config', 'show']);
      return { rows: [{ agents: { codex: { argv: ['offline'] } } }] };
    }, {
      configuredFirstTurn: async options => { seen.push(options); return { ok: true, text: 'done' }; },
      saveTrace: () => assert.fail('no user traces'),
    }),
  };
  for (const [i, alias] of aliases.entries()) {
    const tool = tools.get(alias);
    for (const field of ['model', 'reasoning_effort']) {
      assert.equal(tool.parameters[field].type, 'string');
      assert.notEqual(tool.parameters[field].required, true);
    }
    const session = `review-${i}`;
    const executionConfig = { model: `native/model-${i}`, reasoningEffort: i ? 'high' : 'low' };
    const result = await tool.execute({ ...task, session, permissions: 'deny-all', model: executionConfig.model,
      reasoning_effort: executionConfig.reasoningEffort }, exec);
    assert.deepEqual(result, { kind: 'activation', name: 'task-1' });
    assert.deepEqual(activations[i].agentOptions, { backend: 'codex', session, autoEnsure: true, permissions: 'deny-all', timeout: 180, executionConfig });
    const frames = [];
    assert.equal(await handleCollaborationRequest(lines[i], {
      runCollaboration: args => runCollaboration(args, deps), write: frame => frames.push(frame),
    }), true);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].jobState, 'completed');
    assert.deepEqual(seen[i].executionConfig, executionConfig);
    assert.equal(seen[i].requestId, frames[0].requestId);
    assert.equal(seen[i].permissions, 'deny-all');
    assert.equal(seen[i].session, session);
  }
});

test('single overrides stay sparse; omitted options retain legacy defaults for either backend', async () => {
  const { tools, lines } = await plugin();
  const tool = tools.get(aliases[0]);
  await tool.execute({ ...task, model: 'native' }, exec);
  await tool.execute({ ...task, reasoning_effort: 'high' }, exec);
  assert.deepEqual(JSON.parse(lines[0]).executionConfig, { model: 'native' });
  assert.deepEqual(JSON.parse(lines[1]).executionConfig, { reasoningEffort: 'high' });
  for (const backend of ['codex', 'antigravity']) {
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
  for (const alias of aliases) for (const field of ['model', 'reasoning_effort']) {
    await assert.rejects(tools.get(alias).execute({ ...task, backend: 'antigravity', [field]: 'native' }, exec), /Codex/);
    for (const value of [null, 1, [], {}, '', ' ', ' padded', '--option', 'x\nline', 'x\x7f', 'x'.repeat(257)]) {
      await assert.rejects(tools.get(alias).execute({ ...task, [field]: value }, exec), /Invalid/);
    }
  }
  for (const patch of [{ executionConfig: { model: 'native' } }, { reasoningEffort: 'high' }, { effort: 'high' }]) {
    await assert.rejects(tools.get(aliases[0]).execute({ ...task, ...patch }, exec), /reasoning_effort/);
  }
  assert.equal(activations.length, 0);
});

const request = { action: 'send', backend: 'codex', cwd: resolve('.'), session: 'review', prompt: task.prompt,
  requestId: 'choice-1', executionConfig: { model: 'native', reasoningEffort: 'high' } };

test('worker rejects non-wire fields and invalid configurations before dispatch', async () => {
  let calls = 0;
  for (const patch of [{ backend: 'antigravity' }, { reasoningEffort: 'high' }, { model: 'native' }, { argv: [] },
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
