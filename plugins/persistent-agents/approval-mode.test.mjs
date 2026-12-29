import test from 'node:test';
import assert from 'node:assert/strict';
import { decidePermission, validateApprovalMode } from './approval-mode.mjs';

const always = { kind: 'allow_always', optionId: 'always' };
const once = { kind: 'allow_once', optionId: 'once' };
const reject = { kind: 'reject_once', optionId: 'no' };
const request = kind => ({ toolCall: { kind }, options: [reject, always, once] });

test('native policy grants only structured kinds and prefers a single-use option', () => {
  for (const [mode, approved] of [
    ['deny-all', []], ['approve-reads', ['read', 'search']],
    ['approve-writes', ['read', 'search', 'edit', 'write']],
    ['approve-all', ['read', 'search', 'fetch', 'edit', 'write', 'execute', 'delete', 'move', 'switch_mode']],
  ]) {
    validateApprovalMode(mode);
    for (const kind of ['read', 'search', 'fetch', 'edit', 'write', 'execute', 'delete', 'move', 'switch_mode', 'unknown']) {
      assert.deepEqual(decidePermission(mode, request(kind)), approved.includes(kind)
        ? { kind, decision: 'approved', outcome: { outcome: 'selected', optionId: 'once' } }
        : { kind, decision: 'denied', outcome: { outcome: 'cancelled' } }, `${mode}: ${kind}`);
    }
  }
  for (const mode of ['approve-reads', 'approve-writes'])
    assert.equal(decidePermission(mode, { kind: 'read', options: [always] }).decision, 'denied');
  assert.equal(decidePermission('approve-all', { kind: 'read', options: [always] }).outcome.optionId, 'always');
  assert.throws(() => validateApprovalMode('unknown'), { code: 'PROJECT_ACCESS_UNSUPPORTED' });
});

test('ambiguous, elevated, missing and malformed permissions fail closed', () => {
  for (const params of [undefined, {}, { options: [once], toolCall: { title: 'read' } },
    { ...request('read'), kind: 'execute' }, { ...request('edit'), permission: { kind: 'delete' } },
    { ...request('read'), requiresElevation: true },
    { options: [once], toolCall: { kind: 'read', rawInput: { command: 'not a read' } } },
    { options: [once], toolCall: { kind: 'edit', rawInput: { sandbox_permissions: 'require_escalated' } } },
    ...[undefined, {}, [reject], [null, { kind: 'allow_once', optionId: ' ' }], [once, { ...reject, optionId: 'once' }]]
      .map(options => ({ kind: 'read', options }))]) {
    assert.equal(decidePermission('approve-writes', params).decision, 'denied');
  }
  assert.equal(decidePermission('unknown', request('read')).decision, 'denied');
});
