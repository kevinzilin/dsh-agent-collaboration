import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSnapshot, publicObservationDetails } from './observation-details.mjs';
import { ERROR_CODES, publicError } from './projection.mjs';

test('only the last line of a saved complete reply can report a review verdict', () => {
  const observe = (answer, job = {}, result = {}) => summarizeSnapshot({
    job: { state: 'completed', ...job }, result: { answer, ...result },
    events: [{ kind: 'message.completed', actor: { role: 'user' }, payload: { text: '[REVIEW:PASS]' } }],
  });
  for (const verdict of ['pass', 'findings', 'insufficient']) {
    const details = observe(`PRIVATE_SENTINEL\r\n[REVIEW:${verdict.toUpperCase()}]\r\n`);
    assert.equal(details.reviewVerdict, verdict);
    assert.equal(details.sourceGap, false);
    assert.deepEqual(publicObservationDetails(details), details);
    assert.doesNotMatch(JSON.stringify(details), /PRIVATE_SENTINEL/);
  }
  const pass = '[REVIEW:PASS]';
  for (const answer of ['普通完成', '通过', '测试证据不足', '示例 ' + pass, pass + '\n尚未审查', '[REVIEW:OTHER]']) {
    assert.equal(observe(answer).reviewVerdict, undefined);
  }
  for (const state of ['failed', 'unknown', 'running', 'cancelled']) assert.equal(observe(pass, { state }).reviewVerdict, undefined);
  assert.equal(observe(pass, { metadataOnly: true }).reviewVerdict, undefined);
  assert.equal(observe(pass, {}, { truncated: true }).reviewVerdict, undefined);
  assert.equal(publicObservationDetails({ schemaVersion: 1, reviewVerdict: 'PRIVATE' }).reviewVerdict, undefined);
});

test('real-history shaped summaries keep dropped totals separate from independently stored final', () => {
  for (const [droppedEvents, characters] of [[482, 4910], [3078, 4146]]) {
    const eventGap = { code: 'EVENT_SINK_OVERFLOW', droppedEvents, deliveryUncertain: true };
    const snapshot = { job: { state: 'completed', observationGap: true }, result: { answer: 'x'.repeat(characters), eventGap, warnings: ['PRIVATE_SENTINEL repeated overflow'], truncated: false }, events: [
      { visibility: 'public', kind: 'observation.gap', payload: eventGap }, { visibility: 'public', kind: 'observation.gap', payload: { reason: 'PRIVATE_SENTINEL repeated overflow' } },
    ] };
    const before = JSON.stringify(snapshot), details = summarizeSnapshot(snapshot);
    assert.equal(details.sourceGap, true); assert.equal(details.reasons.length, 1);
    assert.equal(details.reasons[0].droppedEvents, droppedEvents); assert.equal(details.reasons[0].deliveryUncertain, true);
    assert.deepEqual(details.final, { availability: 'independently_saved', sourceTruncated: false, characters });
    assert.doesNotMatch(JSON.stringify(details), /PRIVATE_SENTINEL|answer|warnings/);
    assert.equal(JSON.stringify(snapshot), before);
  }
});

test('state and conversation never prove independently stored final or source truncation', () => {
  for (const state of ['completed', 'failed', 'running', 'unknown']) {
    const details = summarizeSnapshot({ job: { state, observationGap: true }, events: [{ kind: 'message.completed', payload: { text: 'not a result' } }] });
    assert.deepEqual(details.final, { availability: 'unknown', sourceTruncated: null, characters: null });
    assert.equal(details.reasonUnknown, true); assert.deepEqual(details.reasons, []);
  }
  const result = summarizeSnapshot({ job: { state: 'unknown' }, result: { answer: 'saved', truncated: true } });
  assert.equal(result.final.availability, 'independently_saved'); assert.equal(result.final.sourceTruncated, true);
  assert.equal(summarizeSnapshot({ job: {}, result: { answer: '' } }).final.availability, 'unavailable');
});

test('safe bounded projection excludes unknown fields, invalid counts, codes and final provenance', () => {
  const result = publicObservationDetails({ schemaVersion: 1, sourceGap: true, reasons: [{ code: 'secret', droppedEvents: 100 }, { code: 'EVENT_SINK_FAILED', droppedEvents: -1, deliveryUncertain: true, text: 'private' }], final: { availability: 'completed', sourceTruncated: false, characters: 99 }, warning: 'private' });
  assert.deepEqual(result.reasons, [{ code: 'EVENT_SINK_FAILED', droppedEvents: null, deliveryUncertain: true }]);
  assert.deepEqual(result.final, { availability: 'unknown', sourceTruncated: null, characters: null });
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  assert.equal(publicObservationDetails({ schemaVersion: 2 }), undefined);
});

test('only explicit failed and unknown results carry safe execution codes, separate from delivery gaps', () => {
  const codes = [...ERROR_CODES];
  for (const code of ['EXECUTION_FAILED', 'RUNTIME_MODULE_MISMATCH', 'RUNTIME_MODULE_LOAD_FAILED', 'ACPX_OWNED_RUNTIME_INCOMPATIBLE',
    'DEPENDENCY_MISSING', 'RUNTIME_PACKAGE_INVALID', 'RUNTIME_PATH_INVALID', 'RUNTIME_VERSION_UNSUPPORTED', 'RUNTIME_PLATFORM_UNSUPPORTED']) {
    assert.equal(publicError({ code }).code, code);
  }
  for (const code of [...codes, 'constructor', '__proto__', ['EMPTY_RESPONSE'], 'EMPTY_RESPONSE ', 'SINK_ERROR', 'PRIVATE_SENTINEL', undefined]) {
    const snapshot = { job: { state: 'failed' }, result: { answer: ' \r\n\t', error: { code, message: 'PRIVATE_SENTINEL', details: { command: 'PRIVATE_SENTINEL' } }, warnings: ['PERMISSION_DENIED'] },
      events: [{ kind: 'tool.failed', visibility: 'public', payload: { reason: 'PERMISSION_DENIED' } }] };
    const details = summarizeSnapshot(snapshot);
    assert.equal(details.failureCode, codes.includes(code) ? code : undefined);
    assert.deepEqual(publicObservationDetails(details), details);
    assert.equal(publicObservationDetails({ schemaVersion: 1, failureCode: code }).failureCode, details.failureCode);
    assert.equal(details.sourceGap, false); assert.deepEqual(details.reasons, []); assert.equal(details.reasonUnknown, false);
    assert.equal(details.final.availability, 'unavailable'); assert.doesNotMatch(JSON.stringify(details), /PRIVATE_SENTINEL|command|message/);
    assert.equal(summarizeSnapshot(snapshot, { state: 'unknown' }).failureCode, details.failureCode);
    for (const state of ['accepted', 'running', 'cancelling', 'completed', 'cancelled']) assert.equal(summarizeSnapshot(snapshot, { state }).failureCode, undefined);
  }
  for (const state of ['failed', 'unknown']) assert.equal(summarizeSnapshot({ job: { state }, result: { answer: '' } }).failureCode, undefined);
});

test('only configuration errors carry exact phase and cause labels, never on metadata-only jobs', () => {
  const details = { phase: 'configure_effort', causeCode: -32602, acknowledged: ['model'], raw: 'PRIVATE' };
  for (const code of ['CONFIGURATION_FAILED', 'CONFIGURATION_OUTCOME_UNKNOWN', 'TURN_FAILED']) {
    for (const metadataOnly of [false, true]) {
      const result = { error: { code, details, message: 'PRIVATE' } };
      const summary = summarizeSnapshot({ job: { state: 'failed', metadataOnly }, result });
      const allowed = !metadataOnly && code !== 'TURN_FAILED';
      assert.equal(summary.failureCode, code);
      assert.equal(summary.failurePhase, allowed ? details.phase : undefined);
      assert.equal(summary.failureCauseCode, allowed ? details.causeCode : undefined);
      assert.doesNotMatch(JSON.stringify(summary), /acknowledged|PRIVATE/);
      assert.deepEqual(publicObservationDetails(summary), summary);
    }
  }
  for (const failureCode of ['PRIVATE', 'CONFIGURATION_FAILED', 'EXECUTION_FAILED']) {
    const projected = publicObservationDetails({ schemaVersion: 1, failureCode, failurePhase: 'PRIVATE', failureCauseCode: '-32602' });
    assert.doesNotMatch(JSON.stringify(projected), /PRIVATE|failurePhase|failureCauseCode/);
  }
});

test('empty history, intentional omission and a saved reply remain distinct without rewriting the source', () => {
  const result = Object.freeze({ answer: ' \r\n\u3000' });
  assert.equal(summarizeSnapshot({ job: { state: 'completed' }, result }).final.availability, 'unavailable');
  assert.equal(summarizeSnapshot({ job: { state: 'completed', metadataOnly: true }, result }).final.availability, 'unknown');
  assert.equal(summarizeSnapshot({ job: { state: 'completed' }, result: { answer: '  x  ' } }).final.characters, 5);
  const failure = summarizeSnapshot({ job: { state: 'failed', metadataOnly: true }, result: { answer: '', error: { code: 'PERMISSION_DENIED' }, eventGap: { code: 'SINK_TIMEOUT' } } });
  assert.equal(failure.failureCode, 'PERMISSION_DENIED'); assert.equal(failure.sourceGap, true);
  assert.deepEqual(failure.reasons.map(r => r.code), ['SINK_TIMEOUT']);
});

test('known storage limits and read-only uncertainty are separate bounded reasons', () => {
  const result = summarizeSnapshot({ job: { observationGap: true }, tail: true, events: [{ visibility: 'public', kind: 'observation.gap', payload: { reason: 'Event limit reached; detailed events stopped. Final result remains separate.' } }] });
  assert.deepEqual(result.reasons.map(r => r.code), ['EVENT_LIMIT', 'INCOMPLETE_JOURNAL']);
  assert.equal(result.snapshotRetention, false);
});
