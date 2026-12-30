import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeSession, configureSession, defaultStore, ensureSession, getSessionHistory, getSessionStatus,
  sendTurn, summarizeRecord, withSessionLock } from './turn-lifecycle.mjs';
import { withSessionLock as sharedLock } from './shared-send.mjs';

// Real disk lease + real newline-framed ACP client. Only the process is simulated.
async function fixture(t, flags = {}) {
  const root = await mkdtemp(join(tmpdir(), 'owned-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = { backend: 'codex', session: 'test', cwd: root, argv: ['fixture'], prompt: '/help password=PRIVATE',
    requestId: 'r1', permissions: 'approve-writes' };
  const calls = [], snapshots = [], writes = [], responses = [];
  const store = defaultStore({ sessionRoot: root });
  const read = () => store.readSnapshot(input);
  const options = [
    { id: 'model', category: 'model', currentValue: 'm', options: [{ value: 'm' }, { value: 'new' }] },
    { id: 'reasoning_effort', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
    { id: 'mode', currentValue: 'read-only' },
  ];
  async function spawnOwned({ argv, cwd }) {
    calls.push('spawn');
    assert.deepEqual(argv, input.argv);
    assert.equal(cwd, input.cwd);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const frame = body => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
    const message = text => frame({ method: 'session/update', params: { sessionId: 'native',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    let promptId;
    child.stdin.on('data', data => {
      const { method, params, id, result } = JSON.parse(data);
      if (!method) { responses.push(result); return; }
      calls.push(method); writes.push(params);
      if (method === 'session/prompt') promptId = id;
      setImmediate(async () => {
        const snapshot = await read();
        snapshots.push([method, snapshot]);
        const reply = result => frame({ id, result });
        const reject = () => frame({ id, error: { code: -1, message: 'PRIVATE' } });
        switch (method) {
          case 'initialize': return reply({ agentCapabilities: { loadSession: true } });
          case 'session/load':
            message('PRIVATE_REPLAY');
            if (flags.loadFails) return reject();
            return reply({ sessionId: flags.replace ? 'other' : 'native', configOptions: options });
          case 'session/new': return reply({ sessionId: 'native', agentSessionId: 'agent', configOptions: options });
          case 'session/set_config_option':
            if (flags.unconfirmed === params.configId) return reply({});
            options.find(o => o.id === params.configId).currentValue = params.value;
            return reply({ configOptions: options });
          case 'session/prompt':
            if (flags.hang) return;
            if (flags.disconnect) return child.stdout.end();
            if (flags.rpcError) return reject();
            if (flags.permission) {
              frame({ id: 'p', method: 'session/request_permission', params: { sessionId: 'native',
                toolCall: { kind: 'execute', toolCallId: 'tool' }, options: [{ kind: 'allow_once', optionId: 'yes' }] } });
              if (!flags.earlyReply) await new Promise(resolve => setImmediate(resolve));
            } else { message('answer token=PRI'); message('VATE ok'); }
            reply({ stopReason: flags.stopReason ?? 'end_turn' });
            message('PRIVATE_LATE');
            return;
          case 'session/cancel':
            if (flags.confirmCancel) frame({ id: promptId, result: { stopReason: 'cancelled' } });
        }
      });
    });
    return { child, async retire() {
      calls.push('retire'); snapshots.push(['retire', await read()]);
      if (flags.cleanupError) throw Error('PRIVATE');
      return { rootExited: true, descendantsExited: !flags.childAlive };
    } };
  }
  const deps = { store, spawnOwned, cancelGraceMs: 50, controlTimeoutMs: 1000 };
  return { input, calls, writes, snapshots, responses, read, deps, options };
}

test('ensure reserves once, checks exact launcher identity, close is durable and never launches', async t => {
  const { input, calls, deps, read } = await fixture(t);
  assert.equal(defaultStore(deps), deps.store);
  assert.equal(sharedLock, withSessionLock);
  for (const op of [sendTurn, configureSession]) await assert.rejects(op({ ...input, autoEnsure: false }, deps), { code: 'SESSION_MISMATCH' });
  await assert.rejects(getSessionStatus(input, deps), { code: 'SESSION_NOT_FOUND' });
  const first = await ensureSession(input, deps), { recordId } = first.rows[0];
  const identity = { recordId, nativeSessionId: null, acpxRecordId: recordId, acpxSessionId: null, name: input.session };
  assert.deepEqual(first, { ok: true, exitCode: 0, rows: [{ action: 'session_ensured', created: true, ...identity, agentSessionId: null }] });
  assert.equal((await ensureSession(input, deps)).rows[0].created, false);
  assert.equal((await read()).state, 'reserved');
  for (const op of [ensureSession, sendTurn, configureSession, closeSession])
    await assert.rejects(op({ ...input, argv: ['other'] }, deps), { code: 'SESSION_MISMATCH' });
  assert.deepEqual(await closeSession(input, deps), { ok: true, exitCode: 0, rows: [{ action: 'session_closed', ...identity }] });
  assert.equal((await getSessionStatus(input, deps)).session.closed, true);
  for (const op of [ensureSession, sendTurn, configureSession]) await assert.rejects(op(input, deps), { code: 'SESSION_MISMATCH' });
  assert.deepEqual(calls, []);
});

test('host admission and copied runner input use one real lock; snapshots never queue behind it', async t => {
  const { input, deps } = await fixture(t);
  const original = deps.store.withLock;
  let acquired = 0;
  deps.store.withLock = (...args) => { acquired++; return original(...args); };
  await withSessionLock(input, async lease => {
    const first = ensureSession({ ...input }, deps);
    await assert.rejects(ensureSession(input, deps), { code: 'SESSION_BUSY' });
    await first;
    assert.equal((await lease.read()).state, 'reserved');
    assert.equal((await getSessionStatus(input, deps)).status[0].locked, true);
    assert.deepEqual((await getSessionHistory(input, deps)).rows[0].entries, []);
    await assert.rejects(original(input, assert.fail), { code: 'SESSION_BUSY' });
  }, deps);
  assert.equal(acquired, 1);
  assert.equal((await getSessionStatus(input, deps)).status[0].locked, false);
});

test('configure persists native ID before controls; strict resume sends once after confirmed mode and retires before idle', async t => {
  const { input, deps, calls, snapshots, writes, read } = await fixture(t);
  const configured = await configureSession({ ...input, model: 'new', reasoning_effort: 'high' }, deps);
  assert.equal(configured.action, 'configured');
  assert.deepEqual(configured.session, summarizeRecord(await read()));
  assert.equal(configured.session.model, 'new');
  assert.equal(configured.session.reasoningEffort, 'high');
  assert.equal(snapshots.find(([method]) => method === 'session/set_config_option')[1].nativeSessionId, 'native');
  assert.deepEqual(calls, ['spawn', 'initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'retire']);
  assert.equal(snapshots.at(-1)[1].state, 'pending');
  const seen = [];
  const result = await sendTurn({ ...input, autoEnsure: false, onSelection: s => seen.push([calls.at(-1), s]) }, deps);
  assert.deepEqual(calls.slice(6), ['spawn', 'initialize', 'session/load', 'session/set_config_option', 'session/prompt', 'retire']);
  assert.deepEqual(seen, [['session/prompt', { model: 'new', reasoningEffort: 'high' }]]);
  assert.equal(writes.at(-2).value, 'workspace-write');
  assert.match(writes.at(-1).prompt[0].text, /^Delegated task \(literal text\):/);
  assert.equal(snapshots.find(([m]) => m === 'session/load')[1].state, 'pending');
  const beforeExit = snapshots.at(-1)[1];
  assert.equal(beforeExit.state, 'prompting');
  assert.deepEqual(beforeExit.lastTurn, { requestId: input.requestId, exitConfirmed: false });
  assert.deepEqual(beforeExit.history, []);
  assert.equal(result.configurationValidation, 'native-config-receipt');
  assert.equal(result.text, 'answer token=[REDACTED] ok');
  assert.equal(result.recordId, configured.session.recordId);
  assert.equal(result.nativeSessionId, 'native');
  assert.equal(result.agentSessionId, 'agent');
  assert.equal(result.traceAvailable, true);
  const saved = await read();
  assert.equal(saved.state, 'idle');
  assert.equal(saved.lastTurn.exitConfirmed, true);
  assert.equal(saved.lastTurn.stopReason, 'end_turn');
  assert.equal(saved.lastTurn.requestId, input.requestId);
  assert.deepEqual(saved.history.map(e => e.textPreview), ['/help password=[REDACTED]', result.text]);
  assert.deepEqual((await getSessionHistory({ ...input, limit: 1 }, deps)).rows[0].entries, saved.history.slice(-1));
  assert.doesNotMatch(JSON.stringify([saved, result]), /PRIVATE/);
});

test('Codex replays saved effort before prompting when a fresh process loads local defaults', async t => {
  const { input, deps, calls, writes, options, read } = await fixture(t);
  await sendTurn({ ...input, executionConfig: { reasoningEffort: 'high' } }, deps);
  assert.equal((await read()).selection.reasoningEffort, 'high');
  options.find(o => o.id === 'reasoning_effort').currentValue = 'low';
  calls.length = writes.length = 0;
  const result = await sendTurn({ ...input, requestId: 'r2' }, deps);
  assert.deepEqual(calls, ['spawn', 'initialize', 'session/load', 'session/set_config_option',
    'session/set_config_option', 'session/prompt', 'retire']);
  assert.equal(writes[2].configId, 'reasoning_effort');
  assert.equal(writes[2].value, 'high');
  assert.equal(result.text, 'answer token=[REDACTED] ok');
  assert.equal((await read()).selection.reasoningEffort, 'high');
});

test('Antigravity first send uses one process, applies executionConfig and does not run Codex mode', async t => {
  const { input, deps, calls, writes } = await fixture(t);
  const result = await sendTurn({ ...input, backend: 'antigravity', executionConfig: { model: 'new', reasoningEffort: 'high' } }, deps);
  assert.deepEqual(result.reportedSelection, { model: 'new', reasoningEffort: 'high' });
  assert.deepEqual(calls, ['spawn', 'initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt', 'retire']);
  assert.equal(writes.at(-1).prompt[0].text, input.prompt);
});

for (const op of [sendTurn, configureSession]) {
  test(`${op.name}: failed or mismatched load never falls back to new`, async t => {
    for (const flags of [{ loadFails: true }, { replace: true }]) {
      const { input, deps, calls, read } = await fixture(t, flags);
      await configureSession(input, deps);
      calls.length = 0;
      await assert.rejects(op(input, deps), { code: op === configureSession ? 'CONFIGURATION_OUTCOME_UNKNOWN'
        : flags.loadFails ? 'SESSION_RESUME_FAILED' : 'SESSION_MISMATCH' });
      assert.deepEqual(calls, ['spawn', 'initialize', 'session/load', 'retire']);
      assert.equal((await read()).nativeSessionId, 'native');
    }
  });
  test(`${op.name}: unconfirmed configuration never prompts and quarantines a possibly changed selection`, async t => {
    const { input, deps, calls, read } = await fixture(t, { unconfirmed: 'model' });
    await assert.rejects(op({ ...input, model: 'new', executionConfig: { model: 'new' } }, deps),
      { code: op === configureSession ? 'CONFIGURATION_OUTCOME_UNKNOWN' : 'CONFIGURATION_MISMATCH' });
    assert.equal(calls.includes('session/prompt'), false);
    assert.equal(calls.at(-1), 'retire');
    assert.equal((await read()).state, 'unknown');
  });
  test(`${op.name}: rejected or incomplete process retirement quarantines before releasing the lease`, async t => {
    for (const flags of [{ cleanupError: true }, { childAlive: true }]) {
      const { input, deps, calls, read } = await fixture(t, flags);
      await assert.rejects(op(input, deps), { code: 'CLEANUP_FAILED' });
      const saved = await read();
      assert.equal(saved.state, 'unknown');
      assert.equal(saved.quarantineReason, 'CLEANUP_FAILED');
      assert.equal(saved.locked, false);
      assert.deepEqual(saved.history, []);
      for (const mutation of [ensureSession, configureSession, sendTurn, closeSession])
        await assert.rejects(mutation(input, deps), { code: 'SESSION_OUTCOME_UNKNOWN' });
      assert.equal(calls.filter(c => c === 'spawn').length, 1);
      assert.equal(calls.filter(c => c === 'retire').length, 1);
    }
  });
}

test('Codex mode must be acknowledged before selection observation or prompt', async t => {
  const { input, deps, calls } = await fixture(t, { unconfirmed: 'mode' });
  await assert.rejects(sendTurn({ ...input, onSelection: assert.fail }, deps), { code: 'CODEX_MODE_UNCONFIRMED' });
  assert.deepEqual(calls, ['spawn', 'initialize', 'session/new', 'session/set_config_option', 'retire']);
});

test('disconnect, prompt RPC errors and nonterminal stop reasons never retry or publish idle', async t => {
  for (const flags of [{ disconnect: true }, { rpcError: true }, { stopReason: 'max_tokens' }]) {
    const { input, deps, calls, read } = await fixture(t, flags);
    await assert.rejects(sendTurn(input, deps), { code: flags.stopReason ? 'TURN_INCOMPLETE' : 'SESSION_OUTCOME_UNKNOWN' });
    assert.equal(calls.filter(c => c === 'session/prompt').length, 1);
    assert.equal(calls.at(-1), 'retire');
    assert.equal((await read()).state, 'unknown');
  }
});

test('abort and execution timeout cancel the exact prompt before retirement; only the receipt restores idle', async t => {
  for (const confirmCancel of [true, false]) for (const timeout of [true, false]) {
    const { input, deps, calls, read, writes } = await fixture(t, { hang: true, confirmCancel });
    const controller = new AbortController();
    const pending = sendTurn({ ...input, signal: controller.signal, executionTimeout: timeout ? 0.01 : undefined,
      onSelection: () => { if (!timeout) controller.abort(); } }, deps);
    if (confirmCancel) {
      assert.equal((await pending).cancellationConfirmed, true);
      assert.equal((await read()).lastTurn.stopReason, 'cancelled');
    } else await assert.rejects(pending, { code: timeout ? 'EXECUTION_TIMEOUT' : 'ABORTED' });
    assert.deepEqual(calls.slice(-3), ['session/prompt', 'session/cancel', 'retire']);
    assert.deepEqual(writes.at(-1), { sessionId: 'native' });
    assert.equal((await read()).state, confirmCancel ? 'idle' : 'unknown');
  }
});

test('native permission denial is scoped evidence, not a retriable prompt failure', async t => {
  const { input, deps, responses, read } = await fixture(t, { permission: true });
  const result = await sendTurn(input, deps);
  assert.deepEqual(responses, [{ outcome: { outcome: 'cancelled' } }]);
  assert.equal(result.taskFailure, 'PERMISSION_DENIED');
  assert.equal((await read()).state, 'idle');
});

test('unanswered permission RPC at terminal receipt cannot establish a denial', async t => {
  const { input, deps } = await fixture(t, { permission: true, earlyReply: true });
  const result = await sendTurn(input, deps);
  assert.equal(result.taskFailure, 'EMPTY_RESPONSE');
});

test('unadvertised model never writes a prompt; explicit correction loads the same thread', async t => {
  const { input, deps, calls, read } = await fixture(t);
  await assert.rejects(sendTurn({ ...input, executionConfig: { model: 'missing' } }, deps), { code: 'MODEL_UNSUPPORTED' });
  assert.deepEqual(calls, ['spawn', 'initialize', 'session/new', 'retire']);
  const reserved = await read();
  assert.equal(reserved.nativeSessionId, 'native');
  const corrected = await sendTurn({ ...input, requestId: 'corrected', executionConfig: { model: 'new' } }, deps);
  assert.equal(corrected.recordId, reserved.recordId);
  assert.equal(calls.filter(c => c === 'session/new').length, 1);
  assert.equal(calls.filter(c => c === 'session/load').length, 1);
  assert.equal(calls.filter(c => c === 'session/prompt').length, 1);
});

test('a failed idle checkpoint quarantines the already completed turn without retrying', async t => {
  const { input, deps, calls, read } = await fixture(t);
  const original = deps.store.withLock;
  deps.store.withLock = (scope, fn, options) => original(scope, lease => fn({ ...lease,
    commit(record) { if (record.state === 'idle') throw Error('PRIVATE'); return lease.commit(record); },
  }), options);
  await assert.rejects(sendTurn(input, deps), { code: 'SESSION_OUTCOME_UNKNOWN' });
  assert.equal((await read()).state, 'unknown');
  assert.equal(calls.filter(c => c === 'session/prompt').length, 1);
  assert.equal(calls.at(-1), 'retire');
});
