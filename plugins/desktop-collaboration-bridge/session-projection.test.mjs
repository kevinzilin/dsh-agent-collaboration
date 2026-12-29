import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionProjection, publicAssistantText } from './session-projection.mjs';
const key = { requestId: 'native-rpc-1', grantId: 'grant1' };
const msg = (id = 'm1', overrides = {}) => ({ id, role: 'user', source: { kind: 'user', rpcId: key.requestId, principal: { kind: 'collab-bridge', grantId: key.grantId } }, content: [{ type: 'text', text: 'my prompt' }], ...overrides });
const ev = (seq, type, data, extra = {}) => ({ type: 'event', event: { seq, time: 1000 + seq, type, data, ...extra } });
const start = seq => ev(seq, 'turn/start', { turn: 1 });
const user = seq => ev(seq, 'user/message', msg(), { surfaceOp: 'append' });
const assistant = (seq, text = 'public answer', extra = {}) => ev(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'reasoning', text: 'PRIVATE_REASONING' }] }, stream: [{ type: 'reasoning-chunks', texts: ['PRIVATE_STREAM'] }], ...extra }, { surfaceOp: 'append' });
const end = (seq, kind = 'completed') => ev(seq, 'turn/end', { turn: 1, reason: { kind, error: { message: 'PRIVATE_ERROR' } } });
const queued = seq => ev(seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [msg()] });
const snapshot = records => ({ type: 'snapshot', header: { id: 'session1', cwd: 'PRIVATE_CWD' }, cursor: records.at(-1)?.event.seq ?? -1, records, hasMore: false, projections: { private: 'PRIVATE_PROJECTION' } });

function consume(records) { const p = createSessionProjection(key); for (const frame of records) p.ingest(frame); return p.snapshot(); }

test('queue acceptance and consumed turn are distinct; idle/projection does not complete', () => {
  const p = createSessionProjection(key);
  let r = p.ingest(queued(0)); assert.equal(r.attribution.status, 'queued'); assert.equal(r.state, undefined);
  p.ingest(start(1)); r = p.ingest(user(2)); assert.equal(r.attribution.status, 'consumed'); assert.equal(r.attribution.turn, 1); assert.equal(r.state, 'running');
  r = p.ingest(assistant(3)); assert.equal(r.state, 'running');
  r = p.ingest(end(4)); assert.equal(r.state, 'completed'); assert.equal(r.attribution.queuedSeq, 0); assert.equal(r.attribution.consumedSeq, 2);
});

test('common credentials redact before projection retention; user truncation is explicit', () => {
  const secret = 'Bearer abcdefghijklmnopqrst sk-abcdefghijklmnop password="do-not-retain"';
  const input = msg('m1', { content: [{ type: 'text', text: secret + '\n' + 'x'.repeat(100001) }] });
  const result = consume([start(0), ev(1, 'user/message', input), assistant(2, secret), end(3)]);
  const text = JSON.stringify(result);
  for (const raw of ['abcdefghijklmnopqrst', 'sk-abcdefghijklmnop', 'do-not-retain']) assert.equal(text.includes(raw), false);
  assert.equal(result.events.find(e => e.actor.role === 'user').payload.truncated, true);
  assert.equal(result.events.find(e => e.actor.role === 'user').payload.text.length, 100000);
  assert.match(publicAssistantText({ stream: [{ type: 'text-chunks', index: 0, texts: ['Bearer abcdef', 'ghijklmnopqrst'] }] }).text, /REDACTED/);
});

test('public texts only; no raw reasoning, tool params/results/meta, headers or projections', () => {
  const records = [queued(0), start(1), user(2), assistant(3), ev(4, 'tool/call', { turn: 1, step: 1, arguments: 'PRIVATE_ARGUMENTS', name: 'PRIVATE_NAME' }), ev(5, 'tool/result', { turn: 1, step: 1, message: { isError: true, content: [{ type: 'text', text: 'PRIVATE_RESULT' }] }, meta: 'PRIVATE_META', error: { reason: 'PRIVATE_ERROR' } }), end(6)];
  const p = createSessionProjection(key), result = p.ingest(snapshot(records));
  assert.equal(result.reset, true); assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  assert.equal(result.events.filter(e => e.kind === 'message.completed').length, 2);
  assert.equal(result.events.some(e => e.kind === 'tool.failed'), true);
});

test('compact assistant schema extracts public chunks, end blocks replace deltas', () => {
  const stream = [{ type: 'text-chunks', index: 0, time0: 1, dt: [1], texts: ['hel', 'lo'] }, { type: 'reasoning-chunks', index: 1, texts: ['SECRET'] }, { type: 'tool-call-chunks', index: 2, args: ['SECRET'] }, { type: 'chunk', time: 1, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'hello!' } } }, { type: 'chunk', time: 2, chunk: { type: 'text-delta', index: 3, text: 'world' } }];
  assert.equal(publicAssistantText({ stream }).text, 'hello!\nworld');
  const r = consume([start(0), user(1), assistant(2, '', { message: undefined, stream }), end(3)]);
  assert.equal(r.state, 'completed'); assert.equal(r.events.find(e => e.actor.role === 'assistant').payload.text, 'hello!\nworld'); assert.equal(JSON.stringify(r).includes('SECRET'), false);
});

test('optional live frames are omitted but do not poison durable completion', () => {
  const r = consume([start(0), user(1), { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'SECRET' } } }, assistant(2), end(3)]);
  assert.equal(r.liveOmitted, true); assert.equal(r.gap, false); assert.equal(r.state, 'completed');
});

test('exact rpcId AND nonowner grant principal required; unrelated human text never emitted', () => {
  for (const source of [{ kind: 'user', rpcId: key.requestId }, { kind: 'user', rpcId: key.requestId, principal: { kind: 'owner', grantId: key.grantId } }, { kind: 'user', rpcId: key.requestId, principal: { kind: 'collab-bridge', grantId: 'wrong' } }, { kind: 'user', rpcId: 'other', principal: { kind: 'collab-bridge', grantId: key.grantId } }]) {
    const r = consume([start(0), ev(1, 'user/message', msg('x', { source, content: [{ type: 'text', text: 'SECRET_OTHER' }] })), assistant(2), end(3)]);
    assert.notEqual(r.state, 'completed'); assert.equal(r.events.length, 0); assert.equal(JSON.stringify(r).includes('SECRET_OTHER'), false);
  }
});

test('a real job client cannot observe a different or missing input client even with an identical grant and rpcId', () => {
  for (const id of [undefined, 'antigravity', 'codex']) {
    const p = createSessionProjection({ ...key, clientId: 'codex' });
    const input = user(1); input.event.data.source.principal.clientId = id;
    const r = p.ingest(snapshot([start(0), input, assistant(2), end(3)]));
    if (id === 'codex') assert.equal(r.state, 'completed');
    else { assert.equal(r.attribution.status, 'ambiguous'); assert.deepEqual(r.events, []); }
  }
});

test('verified AGENTS, skill, goal and time injected contexts are not human mixing', () => {
  for (const kind of ['agent-instructions', 'skill-invocation', 'skill-catalog', 'goal', 'time-context', 'runtime-context']) {
    const context = seq => ev(seq, 'user/message', msg('context', { source: { kind }, content: [{ type: 'text', text: 'PRIVATE_CONTEXT' }] }));
    for (const inputs of [[context(1), user(2)], [user(1), context(2)]]) {
      const r = consume([start(0), ...inputs, assistant(3), end(4)]);
      assert.equal(r.attribution.mixed, false, kind); assert.equal(r.gap, false, kind); assert.equal(r.state, 'completed', kind);
      assert.equal(JSON.stringify(r).includes('PRIVATE_CONTEXT'), false);
    }
  }
});

function switchNotice(from = 'PRIVATE_previous', to = 'PRIVATE_selected') {
  const summary = `${from} → ${to}`;
  return msg('switch', {
    source: { kind: 'model-selection', form: 'notice', summary: summary.length <= 120 ? summary : `${summary.slice(0, 119)}…` },
    content: [{ type: 'text', text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]` }],
  });
}

test('rc.2 model-switch notice is private context in live and snapshot frames, including bounded summaries', () => {
  for (const notice of [switchNotice(), switchNotice(`provider-a/PRIVATE_${'a'.repeat(132)}`, 'provider-b/next')]) {
    const records = [start(0), user(1), ev(2, 'user/message', notice, { surfaceOp: 'append' }), assistant(3), end(4)];
    for (const frames of [records, [snapshot(records)]]) {
      const r = consume(frames);
      assert.equal(r.state, 'completed'); assert.equal(r.gap, false); assert.equal(r.attribution.mixed, false);
      assert.deepEqual(r.events.map(e => e.nativeSeq), [1, 3, 4]);
      assert.equal(JSON.stringify(r).includes('PRIVATE_'), false);
    }
  }
});

test('model-selection cannot mask human, malformed or inbox inputs, or replace missing sequence evidence', () => {
  const notice = switchNotice(), { source, content } = notice;
  for (const change of [
    { source: { kind: 'model-selection' } }, { source: { ...source, form: 'relay' } },
    { source: { ...source, summary: 'wrong' } }, { source: { ...source, rpcId: key.requestId } },
    { source: { ...source, principal: { kind: 'owner' } } }, { role: 'assistant' },
    { content: [{ type: 'text', text: 'PRIVATE_INPUT' }] }, { content: [...content, { type: 'image' }] },
    { content: [{ ...content[0], extra: 'PRIVATE_INPUT' }] }, { content: [{ ...content[0], type: 'reasoning' }] },
  ]) {
    const r = consume([start(0), user(1), assistant(2), ev(3, 'user/message', { ...notice, ...change }), end(4)]);
    assert.equal(r.state, 'unknown'); assert.ok(r.gaps.includes('unknown-user-source'));
    assert.equal(r.events.some(e => e.actor.role === 'assistant'), false);
    assert.equal(JSON.stringify(r).includes('PRIVATE_'), false);
  }
  const inbox = ev(0, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [msg(), notice] });
  assert.equal(consume([inbox, start(1), user(2), assistant(3), end(4)]).state, 'unknown');
  const valid = ev(2, 'user/message', notice);
  assert.equal(consume([start(0), user(1), valid, assistant(4), end(5)]).state, 'unknown');
  const human = ev(3, 'user/message', { ...notice, source: { kind: 'user' } });
  assert.equal(consume([start(0), user(1), valid, human, assistant(4), end(5)]).attribution.mixed, true);
});

test('installed log-only metadata advances cursor without leaking data or creating attribution gaps', () => {
  const types = ['sandbox/mode', 'approval/policy', 'permission/preset', 'session/title', 'session/title-llm-request'];
  const records = [queued(0), start(1), user(2), ...types.map((type, index) => ev(index + 3, type, { private: 'PRIVATE_METADATA', messages: 'PRIVATE_TITLE_PROMPT' })), assistant(8), end(9)];
  for (const frames of [records, [snapshot(records)]]) {
    const result = consume(frames);
    assert.equal(result.state, 'completed'); assert.equal(result.gap, false); assert.deepEqual(result.gaps, []);
    assert.equal(result.cursor, 9); assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  }
  const missing = consume(records.filter(frame => frame.event.seq !== 5));
  assert.equal(missing.state, 'unknown'); assert.ok(missing.gaps.includes('native-sequence-gap'));
  const novel = consume(records.map(frame => frame.event.seq === 5 ? ev(5, 'permission/unknown-event', { private: 'PRIVATE' }) : frame));
  assert.equal(novel.state, 'unknown'); assert.ok(novel.gaps.includes('unknown-event'));
});

test('unknown injected source is attribution gap, never silently exempt or completed', () => {
  const r = consume([start(0), user(1), ev(2, 'user/message', msg('unknown', { source: { kind: 'not-verified-context' }, content: [{ type: 'text', text: 'PRIVATE_UNKNOWN' }] })), assistant(3), end(4)]);
  assert.equal(r.attribution.mixed, false); assert.equal(r.gap, true); assert.equal(r.gaps.includes('unknown-user-source'), true); assert.equal(r.state, 'unknown');
  assert.equal(JSON.stringify(r).includes('PRIVATE_UNKNOWN'), false);
});

const other = seq => ev(seq, 'user/message', msg('other', { source: { kind: 'user' }, content: [{ type: 'text', text: 'PRIVATE_OTHER' }] }));
test('interleaved human before or after own consumed input marks mixed and cannot succeed', () => {
  for (const inputs of [[other(1), user(2)], [user(1), other(2)]]) {
    const r = consume([start(0), ...inputs, assistant(3), end(4)]);
    assert.equal(r.attribution.mixed, true); assert.equal(r.state, 'unknown'); assert.equal(JSON.stringify(r).includes('PRIVATE_OTHER'), false);
  }
});

test('replacing only the other consumed input cannot unmix a turn or reveal its answer', () => {
  const replace = ev(3, 'system/message', {}, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } });
  const frames = [start(0), user(1), other(2), replace, assistant(4), end(5)];
  for (const r of [consume(frames), consume([snapshot(frames)])]) {
    assert.equal(r.attribution.mixed, true); assert.equal(r.state, 'unknown');
    assert.equal(r.events.some(e => e.actor.role === 'assistant'), false);
  }
});

test('late unrelated input retracts prior assistant output via reset, no inferred answer sharing', () => {
  const p = createSessionProjection(key); p.ingest(start(0)); p.ingest(user(1));
  assert.equal(p.ingest(assistant(2)).events.length, 1);
  const r = p.ingest(other(3));
  assert.equal(r.reset, true); assert.equal(r.attribution.mixed, true); assert.equal(r.events.some(e => e.actor.role === 'assistant'), false);
});

test('wrong turn end, gaps, interrupted answer and unknown reasons never claim success', () => {
  assert.equal(consume([start(0), user(1), ev(2, 'turn/end', { turn: 9, reason: { kind: 'completed' } })]).state, 'running');
  assert.equal(consume([start(0), user(1), assistant(3), end(4)]).state, 'unknown');
  assert.equal(consume([start(0), user(1), assistant(2, 'partial', { interrupted: true }), end(3)]).state, 'unknown');
  assert.equal(consume([start(0), user(1), end(2, 'brand-new')]).state, 'unknown');
  assert.equal(consume([start(0), user(1), end(2, 'error')]).state, 'failed');
  assert.equal(consume([start(0), user(1), end(2, 'aborted')]).state, 'cancelled');
});

test('snapshot reset, repeated native event and replacement safe window', () => {
  const p = createSessionProjection(key); let r = p.ingest(snapshot([start(0), user(1), assistant(2, 'old')]));
  assert.equal(r.reset, true); assert.equal(p.ingest(assistant(2, 'old')).events.length, 0);
  const replacement = assistant(3, 'new'); replacement.event.surfaceOp = { op: 'replace', startSeq: 2, endSeq: 2 };
  r = p.ingest(replacement); assert.equal(r.reset, true); assert.deepEqual(r.events.filter(e => e.actor.role === 'assistant').map(e => e.payload.text), ['new']);
  assert.equal(JSON.stringify(r).includes('PRIVATE'), false);
});

test('partial baseline without turn start cannot infer attribution; missing schema is gap', () => {
  const p = createSessionProjection(key); let r = p.ingest(snapshot([user(20), assistant(21), end(22)]));
  assert.equal(r.attribution.status, 'ambiguous'); assert.equal(r.state, 'unknown');
  r = p.ingest({ type: 'event', event: { seq: 23, time: 100, type: 'unknown-dangerous', data: { text: 'PRIVATE' } } });
  assert.equal(r.gap, true); assert.equal(JSON.stringify(r).includes('PRIVATE'), false);
});

test('queue canceled is removed not consumed; no same request reuse across turns', () => {
  const r = consume([queued(0), ev(1, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })]);
  assert.equal(r.attribution.status, 'removed'); assert.equal(r.state, 'cancelled');
  assert.equal(r.events.at(-1).kind, 'job.cancelled');
  const mixed = consume([start(0), user(1), end(2), ev(3, 'turn/start', { turn: 2 }), user(4)]);
  assert.equal(mixed.attribution.status, 'ambiguous'); assert.equal(mixed.state, 'unknown');
});

test('a partial queue baseline tracks absolute offsets and does not settle another cancellation', () => {
  const splice = (seq, start, removedCount, inserted = [], target = 'next-turn') =>
    ev(seq, 'agent/inbox/spliced', { target, start, removedCount, inserted, outcome: 'canceled' });
  const p = createSessionProjection(key);
  const q = queued(30); q.event.data.start = 4;
  p.ingest(snapshot([q]));
  assert.equal(p.ingest(splice(31, 0, 2)).attribution.status, 'queued');
  assert.equal(p.ingest(splice(32, 2, 1, [], 'next-step')).state, undefined);
  const other = msg('other', { source: { kind: 'user' } });
  assert.equal(p.ingest(splice(33, 2, 0, [other])).state, undefined);
  assert.equal(p.ingest(splice(34, 3, 1)).state, 'cancelled');
  for (const records of [
    [queued(0), splice(2, 0, 1)],
    [queued(0), splice(1, 0, 1, [msg()])],
    [queued(0), queued(1), splice(2, 0, 1)],
    [queued(0), splice(1, 0, 1), start(2), user(3), end(4)],
  ]) {
    const result = createSessionProjection(key).ingest(snapshot(records));
    assert.equal(result.state, 'unknown');
    assert.ok(!result.events.some(event => event.kind === 'job.cancelled'));
  }
  assert.equal(consume([queued(0), start(1), user(2), splice(3, 0, 1)]).state, 'running');
});

test('only a complete native turn without public text fails as an empty response', () => {
  for (const records of [[start(0), user(1), end(2)], [start(0), user(1), assistant(2, ' \n '), end(3)]]) {
    const result = consume(records);
    assert.equal(result.state, 'failed');
    assert.deepEqual(result.events.at(-1).payload, { state: 'failed', reason: 'completed' });
  }
  assert.equal(consume([start(0), user(1), assistant(2, ''), end(4)]).state, 'unknown');
  assert.equal(consume([start(0), user(1), assistant(2, 'public'), assistant(3, ''), end(4)]).state, 'completed');
  assert.equal(consume([start(0), user(1), assistant(2, ' '.repeat(100000) + 'answer'), end(3)]).state, 'completed');
});
