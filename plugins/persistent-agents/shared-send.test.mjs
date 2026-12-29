import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnCollector, executeTurn, sanitizeEvent, sharedSend } from './shared-send.mjs';

const record = { recordId: 'record', nativeSessionId: 'native', agentSessionId: 'agent' };
const reportedSelection = { model: 'm', reasoningEffort: 'high' };
const selection = { selection: reportedSelection, reportedSelection, configOptions: [] };
const delta = text => ({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text });
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const update = (update, sessionId = 'native') => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
function fixture(options = {}) {
  const input = { backend: 'codex', prompt: '/help', requestId: 'req', ...options };
  const collector = createTurnCollector(input);
  const frame = message => collector.onFrame(message, 'inbound');
  const run = prompt => executeTurn({ input, record, selection, collector, client: { prompt } });
  const turn = async (body, stopReason = 'end_turn') => run(async ({ onWritten }) => {
    collector.onFrame({ method: 'session/prompt', id: 42 }, 'outbound');
    onWritten();
    await body(collector);
    frame({ id: 42, result: { stopReason } });
    frame(update(chunk('PRIVATE_LATE')));
    return { stopReason };
  });
  return { collector, run, turn, frame };
}

test('sanitizer accepts only explicit public fields, redacts before clipping and omits raw tool data', () => {
  for (const type of ['__proto__', 'constructor', 'toString', 'unknownraw', 'agent_thought_chunk'])
    assert.equal(sanitizeEvent({ type, text: 'PRIVATE' }), null);
  for (const key of ['tag', 'stream', 'role', 'kind', 'visibility', 'channel'])
    assert.equal(sanitizeEvent({ ...delta('PRIVATE'), [key]: 'reasoning' }), null);
  assert.deepEqual(sanitizeEvent({ ...delta('Bearer PRIVATE'), raw: 'PRIVATE' }), delta('Bearer [REDACTED]'));
  const prefix = 'x'.repeat(160);
  assert.deepEqual(sanitizeEvent({ type: 'tool_call', kind: 'execute', toolCallId: prefix + 'PRIVATE',
    rawInput: 'PRIVATE', title: 'PRIVATE', content: 'PRIVATE' }),
  { type: 'tool_call', kind: 'execute', toolCallId: prefix, truncated: true });
});

test('filters before flattening, remembers hidden ID prefixes, redacts across tool and private frames', async () => {
  const seen = [], prefix = 'PRIVATE_TOOL'.repeat(20).slice(0, 160);
  const { turn, frame } = fixture({ onEvents: batch => seen.push(...batch), onEvent: assert.fail });
  frame(update(chunk('PRIVATE_REPLAY')));
  const result = await turn(() => {
    frame(update(chunk('PRIVATE_FOREIGN'), 'other'));
    frame({ ...update(chunk('PRIVATE_FRAME')), private: true });
    frame(update({ ...chunk('PRIVATE_CHUNK'), _meta: { vendor: { channel: 'analysis' } } }));
    frame(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE' } }));
    frame(update(chunk('api_')));
    frame(update({ sessionUpdate: 'tool_call', toolCallId: prefix + '1', kind: 'think' }));
    frame(update({ sessionUpdate: 'tool_call_update', toolCallId: prefix + '2', status: 'failed' }));
    frame(update(chunk('key=PRI')));
    frame(update({ sessionUpdate: 'tool_call', toolCallId: 'visible', kind: 'read', rawInput: 'PRIVATE' }));
    frame(update(chunk('VATE done')));
  });
  assert.equal(result.text, 'api_key=[REDACTED] done');
  assert.equal(seen.filter(e => e.type === 'text_delta').map(e => e.text).join(''), result.text);
  assert.deepEqual(seen.filter(e => e.type === 'tool_call').map(e => e.toolCallId), ['visible']);
  assert.doesNotMatch(JSON.stringify([result, seen]), /PRIVATE/);
  assert.deepEqual(result.trace, seen);
  assert.equal(seen.at(-1).backendReported, true);
});

test('written selection is immediate and isolated; failed writes never report or retry', async () => {
  for (const backend of ['codex', 'antigravity']) {
    const calls = [];
    const { run } = fixture({ backend, onSelection(s) { calls.push({ ...s }); s.model = 'wrong'; throw Error('observer'); } });
    const result = await run(async ({ text, onWritten }) => {
      assert.equal(text, backend === 'codex' ? 'Delegated task (literal text):\n/help' : '/help');
      assert.equal(calls.length, 0);
      onWritten();
      assert.deepEqual(calls, [reportedSelection]);
      return { stopReason: 'end_turn' };
    });
    assert.deepEqual(result.reportedSelection, reportedSelection);
  }
  let writes = 0, reports = 0;
  const { run } = fixture({ onSelection: () => reports++ });
  await assert.rejects(run(() => { writes++; throw Error('write'); }), /write/);
  assert.equal(writes, 1);
  assert.equal(reports, 0);
  await assert.rejects(sharedSend({}), { code: 'SESSION_MISMATCH' });
  await assert.rejects(sharedSend({ record: { state: 'unknown' } }, { runtime: { startTurn: assert.fail } }),
    { code: 'SESSION_OUTCOME_UNKNOWN', message: 'Session is in unknown state' });
});

test('denials, tool failures and Windows diagnostics require the active session and visible evidence', async () => {
  const request = { sessionId: 'native', toolCall: { kind: 'edit' }, options: [{ kind: 'allow_once', optionId: 'edit' }] };
  const { turn, collector, frame } = fixture({ permissions: 'approve-writes' });
  assert.equal(collector.onPermission(request).decision, 'denied');
  const cancelled = await turn(() => {
    assert.equal(collector.onPermission(request).decision, 'approved');
    assert.equal(collector.onPermission({ ...request, sessionId: 'other' }).decision, 'denied');
    assert.equal(collector.onPermission({ ...request, toolCall: { kind: 'execute' } }).decision, 'denied');
    frame(update({ sessionUpdate: 'tool_call', kind: 'execute', toolCallId: 't' }));
    frame(update({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'failed',
      _meta: { terminal_output: { data: 'PRIVATE CreateProcessAsUserW failed: 5\n' } } }));
  }, 'cancelled');
  assert.equal(collector.onPermission(request).decision, 'denied');
  assert.deepEqual(collector.permissionStats, { requested: 2, approved: 1, denied: 1, cancelled: 0 });
  assert.deepEqual(cancelled.error, { code: 'TURN_CANCELLED_AFTER_DENIAL', details: { causeCode: 'WINDOWS_PROCESS_DENIED' } });
  assert.doesNotMatch(JSON.stringify(cancelled), /PRIVATE/);
  for (const [kind, taskFailure] of [['think', 'EMPTY_RESPONSE'], ['execute', 'TOOL_FAILED_NO_ANSWER']]) {
    const f = fixture();
    const result = await f.turn(() => {
      f.frame(update({ sessionUpdate: 'tool_call', toolCallId: 't', kind }));
      f.frame(update({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'failed' }));
    });
    assert.equal(result.taskFailure, taskFailure);
  }
  assert.equal((await fixture().turn(c => c.onPermission(request))).taskFailure, 'PERMISSION_DENIED');
});

test('trace bytes, event count and answer tail are bounded independently of callback mutation', async () => {
  const f = fixture({ onEvent: event => { event.text = 'PRIVATE'; } });
  const result = await f.turn(c => {
    for (let i = 0; i < 300; i++) c.push(delta('\u0000漢😀'.repeat(500)));
  });
  assert.ok(result.trace.length <= 256 && Buffer.byteLength(JSON.stringify(result.trace)) <= 65536);
  assert.equal(result.trace.at(-1).type, 'turn_result');
  assert.equal(result.trace[0].text.length, 1024);
  assert.equal(result.summary.truncated, true);
  assert.equal(result.text.length, 64000);
  assert.equal(result.truncated, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('only a standalone Codex diagnostic is a model refusal', async () => {
  const rejection = "The 'm' model is not supported when using Codex with a ChatGPT account.";
  for (const text of [rejection, 'Selected model is at capacity. Please try a different model.']) {
    const result = await fixture().turn(c => c.push(delta(text)));
    assert.equal(result.error.code, text === rejection ? 'MODEL_UNSUPPORTED' : 'MODEL_AT_CAPACITY');
    assert.equal(result.ok, false);
    const quoted = await fixture().turn(c => c.push(delta('Example: ' + text)));
    assert.equal(quoted.ok, true);
  }
});

test('sink errors and drain deadlines are bounded and never retry in-flight callbacks', async () => {
  for (const code of ['EVENT_SINK_FAILED', 'EVENT_SINK_TIMEOUT', 'EVENT_SINK_DRAIN_LIMIT']) {
    let attempts = 0;
    const gate = Promise.withResolvers();
    const f = fixture({ sinkTimeoutMs: code === 'EVENT_SINK_TIMEOUT' ? 10 : 500,
      sinkFinishMs: code === 'EVENT_SINK_DRAIN_LIMIT' ? 10 : 500,
      onEvent() { attempts++; if (code === 'EVENT_SINK_FAILED') throw Error('PRIVATE'); return gate.promise; } });
    const result = await f.turn(c => { c.push(delta('ok')); });
    if (attempts && code !== 'EVENT_SINK_FAILED') gate.reject(Error('PRIVATE'));
    assert.equal(result.eventGap.code, code);
    assert.equal(attempts, 1);
    assert.equal(result.text, 'ok');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test('count overflow records exact dropped events; partial failure trace stays redacted', async () => {
  let delivered = 0;
  const f = fixture({ onEvents: events => { delivered += events.length; } });
  const result = await f.turn(c => { for (let i = 0; i < 17000; i++) c.push(delta('x')); });
  assert.equal(delivered, 16384);
  assert.deepEqual(result.eventGap, { code: 'EVENT_SINK_OVERFLOW', droppedEvents: 617, deliveryUncertain: true });
  const g = fixture();
  await assert.rejects(g.turn(c => { c.push(delta('pass')); c.push(delta('word=PRIVATE')); throw Error('disconnect'); }),
    e => e.details.partialText === 'password=[REDACTED]' && !JSON.stringify(e.details).includes('PRIVATE'));
});
