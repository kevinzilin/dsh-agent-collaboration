import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSnapshot, publicObservationDetails } from './observation-details.mjs';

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

test('known storage limits and read-only uncertainty are separate bounded reasons', () => {
  const result = summarizeSnapshot({ job: { observationGap: true }, tail: true, events: [{ visibility: 'public', kind: 'observation.gap', payload: { reason: 'Event limit reached; detailed events stopped. Final result remains separate.' } }] });
  assert.deepEqual(result.reasons.map(r => r.code), ['EVENT_LIMIT', 'INCOMPLETE_JOURNAL']);
  assert.equal(result.snapshotRetention, false);
});
