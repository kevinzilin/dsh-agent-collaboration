import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfigurationFailure } from './configuration-error.mjs';
import { CONFIGURATION_CAUSE_CODES, CONFIGURATION_PHASES } from '../../integrations/collab-core/projection.mjs';

const sentinel = 'PRIVATE_SENTINEL_C:\\credentials\\token';
test('native ACPX detailCode survives without copying the original Error', () => {
  const error = Object.assign(new Error(sentinel, { cause: { token: sentinel } }), {
    detailCode: 'SESSION_RESUME_REQUIRED', outputCode: 'RUNTIME', raw: { credentials: sentinel }, path: sentinel,
  });
  assert.deepEqual(normalizeConfigurationFailure(error, 'resume', []), { causeCode: 'SESSION_RESUME_REQUIRED', phase: 'resume', acknowledged: [] });
  assert.doesNotMatch(JSON.stringify(normalizeConfigurationFailure(error, 'resume', [])), /PRIVATE_SENTINEL|credentials/);
});

test('exact unsupported, invalid-parameter and persistence codes remain diagnostic labels', () => {
  for (const code of ['REQUESTED_MODEL_UNSUPPORTED', 'ACP_MODEL_UNSUPPORTED', -32602, 'EIO', 'ENOSPC']) {
    assert.equal(normalizeConfigurationFailure({ code }, 'persist', ['model']).causeCode, code);
  }
  assert.equal(normalizeConfigurationFailure({ outputCode: 'TIMEOUT' }, 'initialization', []).causeCode, 'TIMEOUT');
  assert.equal(normalizeConfigurationFailure({ detailCode: sentinel, code: -32602, outputCode: 'RUNTIME' }, 'configure_effort', []).causeCode, -32602);
});

test('unknown data never gains a guessed classification or escapes finite fields', () => {
  for (const error of [null, undefined, sentinel, {}, { code: '-32602' }, { code: { nested: sentinel } }, { message: 'SESSION_RESUME_REQUIRED', cause: { code: 'ACP_MODEL_UNSUPPORTED' } }]) {
    assert.deepEqual(normalizeConfigurationFailure(error, sentinel, [sentinel, { nested: sentinel }]), { causeCode: 'UNKNOWN', phase: 'unknown', acknowledged: [] });
  }
  assert.deepEqual(normalizeConfigurationFailure({ code: sentinel }, 'verify', ['reasoning_effort', 'model', 'model', { model: sentinel }]), { causeCode: 'UNKNOWN', phase: 'verify', acknowledged: ['model', 'reasoning_effort'] });
  const unread = Object.defineProperties({}, Object.fromEntries(['message', 'cause', 'stack', 'raw'].map(key => [key, { get() { assert.fail(`${key} must not be read`); } }])));
  assert.equal(normalizeConfigurationFailure(unread, 'unknown', null).causeCode, 'UNKNOWN');
});

test('diagnostic contract is finite, frozen and bounded even for oversized inputs', () => {
  assert.ok(Object.isFrozen(CONFIGURATION_CAUSE_CODES)); assert.ok(Object.isFrozen(CONFIGURATION_PHASES));
  assert.equal(CONFIGURATION_CAUSE_CODES.length, 27); assert.equal(CONFIGURATION_PHASES.length, 7);
  for (const phase of CONFIGURATION_PHASES) {
    for (const code of CONFIGURATION_CAUSE_CODES) {
      const result = normalizeConfigurationFailure({ code }, phase, [...Array(10000).fill(sentinel), 'model', 'reasoning_effort']);
      assert.deepEqual(Object.keys(result), ['causeCode', 'phase', 'acknowledged']);
      assert.equal(result.phase, phase); assert.equal(result.causeCode, code); assert.equal(result.acknowledged.length, 2);
      assert.ok(JSON.stringify(result).length < 160);
    }
  }
});
