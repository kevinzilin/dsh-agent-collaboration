import test from 'node:test';
import assert from 'node:assert/strict';
import { readAPI, readConversation } from './worker-api.mjs';
import { createHandler, createFetchRoute } from './index.js';
import { CONVERSATION_LIMITS, LIMITS, READ_ENDPOINTS, frame, validateRead } from './worker-protocol.mjs';

const jobId = 'job-11111111-1111-4111-8111-111111111111';
const desktopId = jobId.replace('job-', 'djob-');
const owner = { principal: { kind: 'owner' } };
const event = (seq, kind = 'message.completed', text = `message ${seq}`, extra = {}) => ({ schemaVersion: 1, jobId, seq, kind, visibility: 'public', actor: { role: 'assistant', backend: 'codex', private: 'secret' }, payload: { text, private: 'secret' }, private: 'secret', ...extra });
function stream(events, extra = {}) {
  const calls = [];
  return { calls, async events(args) {
    calls.push(args); const pending = events.filter(e => e.seq > args.afterSeq), taken = pending.slice(0, args.limit);
    return { events: taken, nextSeq: taken.at(-1)?.seq ?? args.afterSeq, hasMore: pending.length > taken.length, gap: false, ...extra };
  } };
}
const conversation = (reader, args = {}) => readAPI(reader, 'conversation', { jobId, ...args });

test('list/events/conversation carry bounded safe details without result calls or raw warnings', async () => {
  let resultReads = 0;
  const observationDetails = { schemaVersion: 1, sourceGap: true, reasons: [{ code: 'EVENT_SINK_OVERFLOW', droppedEvents: 482, deliveryUncertain: true, reason: 'PRIVATE_SENTINEL' }], final: { availability: 'independently_saved', characters: 4910, sourceTruncated: false, answer: 'PRIVATE_SENTINEL' }, raw: 'PRIVATE_SENTINEL' };
  const reader = { ...stream([event(1, 'observation.gap', '', { payload: { code: 'EVENT_SINK_OVERFLOW', droppedEvents: 482, deliveryUncertain: true, reason: 'PRIVATE_SENTINEL' } }), event(2)], { gap: true, observationDetails }), list: async () => ({ jobs: [{ jobId, observationDetails }], hasMore: false }), result() { resultReads++; throw Error('no additional I/O'); } };
  for (const endpoint of ['list', 'events', 'conversation']) {
    const response = await readAPI(reader, endpoint, endpoint === 'list' ? {} : { jobId });
    assert.equal(response.ok, true);
    const details = endpoint === 'list' ? response.value.jobs[0].observationDetails : response.value.observationDetails;
    assert.equal(details.reasons[0].droppedEvents, 482); assert.equal(details.final.sourceTruncated, false);
    assert.equal(details.final.characters, 4910); assert.doesNotMatch(JSON.stringify(response), /PRIVATE_SENTINEL/);
  }
  assert.equal(resultReads, 0);
  const reasonOnly = await readAPI(stream([event(1, 'observation.gap', '', { payload: { reason: 'PRIVATE_SENTINEL' } })], { gap: true }), 'events', { jobId });
  assert.equal(reasonOnly.value.gap, true); assert.deepEqual(reasonOnly.value.events[0].payload, {});
  assert.doesNotMatch(JSON.stringify(reasonOnly), /PRIVATE_SENTINEL/);
});

test('failure details survive all observer routes without copying arbitrary error, command or activity fields', async () => {
  for (const failureCode of ['PERMISSION_CANCELLED', 'RUNTIME_MODULE_MISMATCH', 'EXECUTION_FAILED', 'CONFIGURATION_OUTCOME_UNKNOWN', 'PRIVATE_SENTINEL', ['PERMISSION_CANCELLED']]) {
    const config = failureCode === 'CONFIGURATION_OUTCOME_UNKNOWN';
    const observationDetails = { schemaVersion: 1, failureCode, failurePhase: 'configure_model', failureCauseCode: -32602, message: 'PRIVATE_SENTINEL', command: 'PRIVATE_SENTINEL' };
    const payload = { reason: 'PRIVATE_SENTINEL', text: 'PRIVATE_SENTINEL', command: 'PRIVATE_SENTINEL', status: 'PRIVATE_SENTINEL', toolKind: 'PRIVATE_SENTINEL', state: 'failed' };
    const reader = { ...stream([event(1, 'job.failed', '', { payload }), event(2, 'tool.failed', '', { payload })], { observationDetails }),
      list: async () => ({ jobs: [{ jobId, state: config ? 'unknown' : 'failed', observationDetails }], hasMore: false }) };
    for (const endpoint of ['list', 'conversation', 'events']) {
      const response = await readAPI(reader, endpoint, endpoint === 'list' ? {} : { jobId });
      const details = endpoint === 'list' ? response.value.jobs[0].observationDetails : response.value.observationDetails;
      assert.equal(details.failureCode, typeof failureCode === 'string' && failureCode !== 'PRIVATE_SENTINEL' ? failureCode : undefined);
      assert.equal(details.failurePhase, config ? 'configure_model' : undefined);
      assert.equal(details.failureCauseCode, config ? -32602 : undefined);
      assert.equal(details.sourceGap, false); assert.doesNotMatch(JSON.stringify(response), /PRIVATE_SENTINEL/);
    }
    assert.equal((await readAPI(reader, 'text', { jobId, seq: 2 })).ok, false);
  }
});

test('worker list cannot flag a running job or add configuration details to metadata-only records', async () => {
  const observationDetails = { schemaVersion: 1, failureCode: 'CONFIGURATION_FAILED', failurePhase: 'verify', failureCauseCode: 'EIO' };
  const jobs = [{ state: 'running', observationDetails }, { state: 'failed', metadataOnly: true, observationDetails }];
  const { value } = await readAPI({ list: async () => ({ jobs, hasMore: false }) }, 'list', {});
  assert.equal(value.jobs[0].observationDetails.failureCode, undefined);
  assert.equal(value.jobs[1].observationDetails.failureCode, 'CONFIGURATION_FAILED');
  assert.doesNotMatch(JSON.stringify(value), /failurePhase|failureCauseCode/);
});

test('event preview projects bounded batch sizes only for tool.updated', async () => {
  const counts = [2, 256, 1, 257, 0, -3, 2.5, '5', null, { private: true }];
  const events = counts.map((updateCount, i) => event(i + 1, 'tool.updated', '', { payload: { updateCount, private: true } }));
  events.push(event(events.length + 1, 'tool.completed', '', { payload: { updateCount: 7 } }));
  const response = await readAPI(stream(events), 'events', { jobId });
  assert.deepEqual(response.value.events.map(row => row.payload), [{ updateCount: 2 }, { updateCount: 256 }, ...Array(events.length - 2).fill({})]);
});

test('strict five-endpoint whitelist and new input bounds fail before reading', async () => {
  assert.deepEqual(READ_ENDPOINTS, ['list', 'events', 'text', 'conversation', 'result']);
  assert.deepEqual(validateRead('conversation', { jobId }), { jobId, afterSeq: 0, limit: 50 });
  assert.deepEqual(validateRead('result', { jobId }), { jobId, offset: 0, limit: 32768 });
  let reads = 0;
  const reader = { events() { reads++; }, result() { reads++; } };
  for (const [endpoint, input] of [
    ['conversation', { jobId, limit: 51 }], ['conversation', { jobId, limit: 0 }], ['conversation', { jobId, afterSeq: -1 }], ['conversation', { jobId, afterSeq: 1.1 }],
    ['conversation', { jobId, root: '/escape' }], ['conversation', { jobId, actor: 'assistant' }], ['conversation', { jobId: '../escape' }],
    ['result', { jobId, limit: 32769 }], ['result', { jobId, offset: -1 }], ['result', { jobId, offset: 16777217 }], ['result', { jobId, seq: 1 }],
    ['result', { jobId, source: 'events' }], ['result', { jobId, limit: '50' }], ['send', { jobId }],
  ]) assert.equal((await readAPI(reader, endpoint, input)).ok, false);
  for (const endpoint of ['conversation', 'result']) {
    const handler = createHandler(reader);
    assert.equal((await handler(endpoint, { jobId }, null, { principal: { kind: 'external' } })).error.code, 'monitor/forbidden');
    const aborted = new AbortController(); aborted.abort();
    assert.equal((await handler(endpoint, { jobId }, aborted.signal, owner)).error.code, 'monitor/cancelled');
    const route = createFetchRoute(endpoint, reader);
    assert.equal(route.path, `/api/collaboration-monitor/${endpoint}`);
  }
  assert.equal(reads, 0);
});

test('conversation scans tool-only pages and stops at last consumed message without dropping remainder', async () => {
  const events = Array.from({ length: 450 }, (_, i) => event(i + 1, 'tool.updated'));
  events.push(...Array.from({ length: 80 }, (_, i) => event(451 + i)));
  const reader = stream(events);
  const first = await conversation(reader);
  assert.equal(first.ok, true); assert.equal(first.value.events.length, 50);
  assert.equal(first.value.tools.length,450);
  assert.deepEqual(first.value.tools[0],{jobId,seq:1,kind:'tool.updated',visibility:'public',payload:{}});
  assert.equal(first.value.nextSeq, 500); assert.equal(first.value.scanned, 500); assert.equal(first.value.hasMore, true); assert.equal(first.value.scanLimited, false);
  assert.deepEqual(reader.calls.map(x => x.afterSeq), [0, 200, 400]); assert.ok(reader.calls.every(x => x.limit <= 200));
  const second = await conversation(reader, { afterSeq: first.value.nextSeq });
  assert.equal(second.value.events.length, 30); assert.equal(second.value.nextSeq, 530); assert.equal(second.value.hasMore, false);
  assert.deepEqual([...first.value.events, ...second.value.events].map(e => e.seq), Array.from({ length: 80 }, (_, i) => 451 + i));
  assert.doesNotMatch(JSON.stringify(first), /secret|private/);
});

test('small message limit retains raw cursor and reports unread tool tail', async () => {
  const reader = stream([event(1), event(2), event(3, 'tool.updated')]);
  const page = (await conversation(reader, { limit: 1 })).value;
  assert.equal(page.nextSeq, 1); assert.equal(page.hasMore, true); assert.equal(page.scanned, 1);
  const next = (await conversation(reader, { afterSeq: 1, limit: 1 })).value;
  assert.equal(next.nextSeq, 2); assert.equal(next.hasMore, true);
  const tail = (await conversation(reader, { afterSeq: 2 })).value;
  assert.deepEqual(tail.events, []); assert.equal(tail.nextSeq, 3); assert.equal(tail.hasMore, false);
});

test('scan cap returns continuation rather than false end of stream', async () => {
  const reader = stream(Array.from({ length: 10001 }, (_, i) => event(i + 1, i === 10000 ? 'message.completed' : 'tool.updated')));
  const first = (await conversation(reader)).value;
  assert.equal(first.tools.length,500);
  assert.equal(first.tools[0].seq,first.nextSeq-499);
  assert.equal(reader.calls.length, 50); assert.equal(first.scanned, 10000); assert.equal(first.nextSeq, 10000);
  assert.equal(first.scanLimited, true); assert.equal(first.hasMore, true); assert.deepEqual(first.events, []);
  const next = (await conversation(reader, { afterSeq: first.nextSeq })).value;
  assert.equal(next.events[0].seq, 10001); assert.equal(next.hasMore, false);
  const exactEnd = (await conversation(stream(Array.from({ length: 10000 }, (_, i) => event(i + 1, 'tool.updated'))))).value;
  assert.equal(exactEnd.scanLimited, false); assert.equal(exactEnd.hasMore, false);
});

test('elapsed budget returns scanned progress without starting another read', async () => {
  let clock = 0, reads = 0;
  const result = await readConversation({ async events() { reads++; clock = CONVERSATION_LIMITS.milliseconds + 1; return { events: [event(1, 'tool.updated')], nextSeq: 1, hasMore: true, gap: false }; } }, { jobId, afterSeq: 0, limit: 50 }, { now: () => clock });
  assert.equal(reads, 1); assert.equal(result.scanned, 1); assert.equal(result.nextSeq, 1); assert.equal(result.hasMore, true); assert.equal(result.scanLimited, true);
});

test('deadline race preserves prior progress and rejects a first-page timeout', async () => {
  let clockReads = 0, reads = 0;
  const progress = await readConversation({ async events() {
    if (++reads === 1) return { events: [event(1, 'tool.updated')], nextSeq: 1, hasMore: true, gap: false };
    return new Promise(() => {});
  } }, { jobId, afterSeq: 0, limit: 50 }, { now: () => ++clockReads <= 2 ? 0 : CONVERSATION_LIMITS.milliseconds - 1 });
  assert.equal(reads, 2); assert.equal(progress.nextSeq, 1); assert.equal(progress.scanned, 1); assert.equal(progress.scanLimited, true); assert.equal(progress.hasMore, true);
  clockReads = 0;
  await assert.rejects(readConversation({ events: () => new Promise(() => {}) }, { jobId, afterSeq: 0, limit: 50 }, { now: () => ++clockReads === 1 ? 0 : CONVERSATION_LIMITS.milliseconds - 1 }), { code: 'WORKER_TIMEOUT' });
});

test('gap is sticky and reset drops all accumulated messages from prior epoch', async () => {
  let reads = 0;
  const page = (await conversation({ async events() {
    return ++reads === 1
      ? { events: [event(1, 'message.completed', 'old epoch'),event(2,'tool.started')], nextSeq: 2, hasMore: true, gap: true, snapshotVersion: 1, observationGap: true }
      : { events: [event(101, 'message.completed', 'new epoch')], nextSeq: 101, hasMore: false, gap: false, snapshotVersion: 2, reset: true, observationGap: false };
  } })).value;
  assert.deepEqual(page.events.map(e => e.payload.text), ['new epoch']); assert.equal(page.reset, true); assert.equal(page.snapshotVersion, 2);
  assert.equal(page.tools,undefined);
  assert.equal(page.nextSeq, 101); assert.equal(page.scanned, 3); assert.equal(page.gap, true); assert.equal(page.observationGap, true);
});

test('version changes without reset restart the new epoch before returning any messages', async () => {
  const cursors = [];
  const page = (await conversation({ async events(args) {
    cursors.push(args.afterSeq);
    if (cursors.length === 1) return { events: [event(1, 'message.completed', 'old')], nextSeq: 1, hasMore: true, gap: false, snapshotVersion: 1 };
    if (cursors.length === 2) return { events: [event(2, 'message.completed', 'new second')], nextSeq: 2, hasMore: false, gap: false, snapshotVersion: 2 };
    return { events: [event(1, 'message.completed', 'new first'), event(2, 'message.completed', 'new second')], nextSeq: 2, hasMore: false, gap: false, snapshotVersion: 2 };
  } })).value;
  assert.deepEqual(cursors, [0, 1, 0]); assert.equal(page.reset, true); assert.equal(page.snapshotVersion, 2);
  assert.deepEqual(page.events.map(e => e.payload.text), ['new first', 'new second']);
});

test('repeated epoch churn and non-progress fail closed, never infinite loop', async () => {
  let reads = 0;
  const churn = await conversation({ async events() { reads++; return { events: [event(1)], nextSeq: 1, hasMore: true, reset: true, snapshotVersion: reads, gap: false }; } });
  assert.equal(churn.error.code, 'monitor/worker-limit'); assert.equal(reads, CONVERSATION_LIMITS.resets + 1);
  for (const page of [
    { events: [], nextSeq: 0, hasMore: true, gap: false },
    { events: [event(1)], nextSeq: 0, hasMore: true, gap: false },
    { events: [event(2), event(1)], nextSeq: 2, hasMore: true, gap: false },
    { events: [], nextSeq: 0, hasMore: true, reset: true, gap: false },
    { events: [event(1, 'reasoning.delta')], nextSeq: 1, hasMore: false, gap: false },
    { events: [event(1, 'tool.updated', 'private', { visibility: 'private' })], nextSeq: 1, hasMore: false, gap: false },
  ]) assert.equal((await conversation({ events: async () => page })).error.code, 'monitor/store-corrupt');
});

test('conversation shares public whitelist and 8192 preview, including worst escaped frame', async () => {
  const text = '\u0000'.repeat(9000);
  const result = await conversation(stream(Array.from({ length: 50 }, (_, i) => event(i + 1, 'message.delta', text))));
  assert.equal(result.value.events[0].payload.text.length, 8192);
  assert.equal(result.value.events[0].payload.previewTruncated, true); assert.equal(result.value.events[0].payload.textLength, 9000);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  assert.ok(frame({ v: 1, id: 1, result }, LIMITS.responseBytes).length < LIMITS.responseBytes);
  assert.throws(() => frame(result, 1024), { code: 'WORKER_LIMIT' });
});

test('native final result uses authoritative completed answer only, paginates losslessly', async () => {
  const text = 'complete😀\n'.repeat(7000); let eventReads = 0, resultReads = 0;
  const reader = { events() { eventReads++; throw Error('must not guess'); }, async result(id) { resultReads++; assert.equal(id, jobId); return { jobId, state: 'completed', result: { answer: text, truncated: true, warnings: ['secret'], error: 'secret', raw: 'secret', limitations: ['secret'] }, private: 'secret' }; } };
  let offset = 0, full = '';
  do {
    const response = await readAPI(reader, 'result', { jobId, offset }); assert.equal(response.ok, true);
    const page = response.value; assert.equal(page.available, true); assert.equal(page.state, 'completed'); assert.equal(page.sourceTruncated, true);
    assert.ok(page.text.length <= 32768); assert.equal(page.nextOffset, offset + page.text.length); full += page.text; offset = page.nextOffset;
    assert.deepEqual(Object.keys(page).sort(), ['jobId', 'state', 'available', 'text', 'nextOffset', 'hasMore', 'sourceTruncated'].sort());
    if (!page.hasMore) break;
  } while (true);
  assert.equal(full, text); assert.ok(resultReads > 1); assert.equal(eventReads, 0);
  assert.equal((await readAPI(reader, 'result', { jobId, offset: text.length + 1 })).error.code, 'monitor/invalid-input');
  const end = (await readAPI(reader, 'result', { jobId, offset: text.length })).value;
  assert.equal(end.text, ''); assert.equal(end.available, true); assert.equal(end.hasMore, false);
});

test('pending, failed and missing final answers stay unavailable and inbound desktop IDs are rejected', async () => {
  for (const state of ['accepted', 'running', 'failed', 'cancelled', 'unknown']) {
    const page = (await readAPI({ result: async () => ({ jobId, state, result: { answer: 'not final', truncated: true } }) }, 'result', { jobId })).value;
    assert.equal(page.available, false); assert.equal(page.text, ''); assert.equal(page.state, state); assert.equal(page.sourceTruncated, null);
  }
  for (const result of [null, {}, { answer: '' }, { answer: ' \t\r\n\u3000' }]) assert.equal((await readAPI({ result: async () => ({ jobId, state: 'completed', result }) }, 'result', { jobId })).value.available, false);
  assert.equal((await readAPI({}, 'result', { jobId: desktopId })).error.code, 'monitor/invalid-input');
  const mismatch = await readAPI({ result: async () => ({ jobId: desktopId, state: 'completed', result: { answer: 'wrong job' } }) }, 'result', { jobId });
  assert.equal(mismatch.error.code, 'monitor/store-corrupt');
});
