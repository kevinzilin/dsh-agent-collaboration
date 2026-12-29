import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createAcpClient } from './client.mjs';
import { createPublicCollector, projectUpdate } from './projection.mjs';
import { createCollaborationReader, createCollaborationService } from '../collab-core/index.mjs';

const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const failed = { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'failed', rawOutput: 'PRIVATE' };
const rpc = frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';

test('permission evidence is only the matching prompt response written by the client', async t => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
  const client = createAcpClient({}, { launchFactory: () => ({ child, dispose: async () => {} }) });
  t.after(() => client.dispose());
  const events = [], frames = [];
  child.stdin.on('data', bytes => frames.push(JSON.parse(bytes)));
  const ask = (sessionId, reject) => rpc({ method: 'session/request_permission', id: 'approval', params: {
    sessionId, toolCall: { rawInput: 'PRIVATE' }, options: [{ optionId: 'yes', kind: 'allow_once' },
      ...(reject ? [{ optionId: 'no', kind: 'reject_once' }] : [])],
  } });
  const update = raw => rpc({ method: 'session/update', params: { sessionId: 'a', update: raw } });
  for (const code of ['PERMISSION_DENIED', 'PERMISSION_CANCELLED', 'EMPTY_RESPONSE']) {
    const collector = createPublicCollector(event => events.push(event));
    const unsubscribe = client.subscribe('a', collector.update, collector.permission);
    child.stdout.write(ask('a', true) + update(chunk('PRIVATE stale answer')));
    const prompt = client.request('session/prompt', { sessionId: 'a', prompt: [] });
    const request = frames.at(-1);
    child.stdout.write(ask('b', true));
    child.stdout.write(update({ sessionUpdate: 'permission', code: 'PERMISSION_DENIED' }));
    if (code !== 'EMPTY_RESPONSE') {
      child.stdout.write(update(failed) + ask('a', false));
      assert.deepEqual(frames.at(-1).result.outcome, { outcome: 'cancelled' });
      if (code === 'PERMISSION_DENIED') {
        child.stdout.write(ask('a', true));
        assert.deepEqual(frames.at(-1).result.outcome, { outcome: 'selected', optionId: 'no' });
        child.stdout.write(ask('a', false));
      }
    }
    child.stdout.write(rpc({ id: request.id, result: { stopReason: 'end_turn' } }) + ask('a', true) + update(chunk('PRIVATE late answer')));
    assert.deepEqual(await prompt, { stopReason: 'end_turn' });
    const result = await collector.result();
    unsubscribe();
    assert.equal(result.taskFailure, code);
    assert.doesNotMatch(JSON.stringify({ result, events, frames }), /PRIVATE|rawInput|rawOutput/);
  }
  assert.deepEqual(events.map(e => e.status), ['failed', 'failed']);
});

test('only failed public tools count; an answer, even beyond the collection limit, wins', async () => {
  const hidden = createPublicCollector();
  hidden.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE' } });
  hidden.update({ sessionUpdate: 'tool_call', toolCallId: 'tool', kind: 'think' });
  hidden.update(failed);
  hidden.update({ ...failed, toolCallId: 'another', status: 'cancelled' });
  hidden.update(chunk('\n '));
  const empty = await hidden.result();
  assert.equal(empty.taskFailure, 'EMPTY_RESPONSE');
  assert.doesNotMatch(JSON.stringify(empty), /PRIVATE/);
  const tool = createPublicCollector();
  tool.update(failed);
  assert.equal((await tool.result()).taskFailure, 'TOOL_FAILED_NO_ANSWER');
  const bounded = createPublicCollector();
  bounded.permission('PERMISSION_DENIED');
  bounded.update(failed);
  bounded.update(chunk(' '.repeat(4 * 1024 * 1024) + 'report'));
  const result = await bounded.result();
  assert.equal(result.eventGap.deliveryUncertain, true);
  assert.equal(result.text.length, 4 * 1024 * 1024);
  assert.equal(result.truncated, true);
  assert.equal(result.taskFailure, undefined);
});

test('native wire visibility is enforced before dropping frame and params metadata', async t => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
  const client = createAcpClient({}, { launchFactory: () => ({ child, dispose: async () => {} }) });
  t.after(() => client.dispose());
  const events = [], collector = createPublicCollector(event => events.push(event));
  client.subscribe('a', collector.update, collector.permission);
  const prompt = client.request('session/prompt', { sessionId: 'a', prompt: [] });
  const notify = (update, frame = {}, params = {}) => child.stdout.write(rpc({
    method: 'session/update', ...frame, params: { sessionId: 'a', update, ...params },
  }));
  const hidden = chunk('PRIVATE');
  for (const marker of [{ visibility: 'private' }, { _meta: { nested: { channel: 'analysis' } } },
    { meta: { role: 'thinking' } }, { private: true }, { source: 'internal' }]) {
    notify(hidden, marker);
    notify(hidden, {}, marker);
    notify({ ...hidden, ...marker });
    notify({ ...hidden, content: { ...hidden.content, ...marker } });
  }
  notify({ sessionUpdate: 'tool_call', toolCallId: 'tool' }, { _meta: { visibility: 'hidden' } });
  notify(failed);
  notify({ ...chunk('public discussion of analysis'), meta: { origin: 'assistant' } });
  child.stdout.write(rpc({ id: 1, result: { stopReason: 'end_turn' } }));
  await prompt;
  const result = await collector.result();
  assert.equal(result.answer, 'public discussion of analysis');
  assert.deepEqual(result.toolEvents, []);
  assert.equal(events.map(event => event.text).join(''), result.answer);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|toolCallId/);
});

test('the journal distinguishes event gaps from truncated native answers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-answer-'));
  const limit = 4 * 1024 * 1024;
  const svc = createCollaborationService({ root, trustedContext: { sourceBackend: 'codex', transport: 'acp' },
    execute: async ({ requestId }) => {
      const collector = createPublicCollector(requestId === 'sink' ? () => { throw Error('sink failed'); } : undefined);
      const text = value => collector.update(chunk(value));
      const first = 'first segment';
      if (requestId === 'event-limit') {
        text(first);
        for (let i = 0; i < 20000; i++) collector.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a' });
        text('\nlast segment');
      } else if (requestId === 'truncated') {
        text('x'.repeat(limit - first.length - 2) + '\n' + first);
        text('😀');
        text('\nlast segment');
      } else if (requestId === 'blank') text(' '.repeat(limit + 1));
      else { text('report\n'); text(first); }
      return { status: 'completed', stopReason: 'end_turn', ...await collector.result() };
    } });
  t.after(async () => {
    await svc.close();
    assert.equal(dirname(root), tmpdir());
    assert.ok(root.startsWith(join(tmpdir(), 'dsh-answer-')));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const reader = createCollaborationReader({ root });
  for (const requestId of ['event-limit', 'sink', 'truncated', 'blank']) {
    const { jobId } = await svc.send({ backend: 'dsh', session: 'cdx-audit', permissions: 'deny-all', requestId, cwd: root, prompt: 'review' });
    await svc.wait(jobId, 10000);
    const { state, result } = await svc.result(jobId);
    const { observationDetails: details } = await reader.status(jobId);
    assert.equal(state, requestId === 'blank' ? 'failed' : 'completed');
    assert.equal(details.sourceGap, true);
    if (requestId === 'event-limit') assert.equal(result.answer, 'first segment\nlast segment');
    if (requestId === 'sink') assert.equal(result.answer, 'report\nfirst segment');
    if (requestId === 'blank') assert.equal(details.failureCode, 'EMPTY_RESPONSE');
    else assert.equal(details.final.sourceTruncated, requestId === 'truncated');
    if (requestId === 'truncated') {
      assert.equal(result.truncated, true);
      assert.equal(result.answer.length, limit - 1);
      assert.ok(result.answer.endsWith('\nfirst segment'));
      assert.ok(details.reasons.some(item => item.code === 'SOURCE_TRUNCATED'));
    }
  }
});

test('private ACP markers never enter a sink or count as an answer or public tool failure', async () => {
  const events = [];
  const collector = createPublicCollector(event => events.push(event));
  for (const _meta of [{ origin: 'analysis' }, { kind: 'think' }, { source: 'PRIVATE' }, { origin: 'reasoning' }]) {
    const message = chunk('PRIVATE');
    for (const update of [{ ...message, _meta }, { ...message, content: { ...message.content, _meta } }]) {
      assert.equal(projectUpdate(update), null);
      collector.update(update);
    }
  }
  collector.update({ sessionUpdate: 'tool_call', toolCallId: 'tool', _meta: { source: 'analysis' } });
  collector.update(failed);
  collector.permission('PERMISSION_DENIED');
  const result = await collector.result();
  assert.equal(result.taskFailure, 'PERMISSION_DENIED');
  assert.equal(result.answer, '');
  assert.deepEqual(result.toolEvents, []);
  assert.deepEqual(events, []);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  const publicMessage = { ...chunk('report'), _meta: { origin: 'assistant' } };
  assert.equal(projectUpdate(publicMessage).text, 'report');
});

test('ambiguous permission options fail the connection without selecting any ID or emitting a receipt', async t => {
  const allow = { kind: 'allow_once', optionId: 'duplicate' };
  const reject = { kind: 'reject_once', optionId: 'duplicate' };
  for (const options of [
    [allow, reject], [reject, allow], [reject, reject], [reject, { kind: 'allow_always', optionId: 'duplicate' }],
    [{ ...reject, optionId: '' }], [reject, { ...allow, optionId: '  ' }], [reject, { kind: 'unknown', optionId: 'other' }],
    [reject, null], [reject, { kind: 'reject_always', optionId: 1 }],
  ]) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    const client = createAcpClient({}, { launchFactory: () => ({ child, dispose: async () => {} }) });
    t.after(() => client.dispose());
    const frames = [], receipts = [];
    child.stdin.on('data', bytes => frames.push(JSON.parse(bytes)));
    client.subscribe('a', () => {}, code => receipts.push(code));
    const prompt = client.request('session/prompt', { sessionId: 'a', prompt: [] });
    const ask = options => rpc({ method: 'session/request_permission', id: 'approval', params: { sessionId: 'a', options } });
    child.stdout.write(ask(options));
    child.stdout.write(ask([reject])); // Late data cannot revive a failed transport.
    await assert.rejects(prompt, { code: 'DSH_ACP_PROTOCOL_ERROR' });
    assert.deepEqual(frames.map(f => f.method), ['session/prompt']);
    assert.deepEqual(receipts, []);
  }
});
