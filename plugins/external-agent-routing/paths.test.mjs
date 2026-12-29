import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolveBackendSpecs } from './index.js';

const config = () => ({ backends: {
  codex: { command: process.execPath, args: [], permission: 'reject', env: { ELECTRON_RUN_AS_NODE: '1' } },
  antigravity: { command: process.execPath, args: ['acp'], permission: 'reject', env: {} },
} });
test('repository Codex launcher is argv not a shell command and config is immutable', () => {
  const value = config();
  value.backends.antigravity.env = {Path:'tools', SYSTEMROOT:'E:\\OS', custom:'value'};
  const before = structuredClone(value);
  const result = resolveBackendSpecs(value);
  assert.deepEqual(result.codex.args, [fileURLToPath(new URL('../../integrations/acpx/codex-launch.mjs', import.meta.url))]);
  assert.deepEqual(result.antigravity.args, ['acp']);
  assert.deepEqual(result.antigravity.env, process.platform === 'win32'
    ? {PATH:'tools', SystemRoot:'E:\\OS', custom:'value'} : value.backends.antigravity.env);
  assert.deepEqual(value, before);
});
test('missing or relative backend executable fails closed without launching anything', () => {
  for (const command of [undefined, '', 'agy', 'relative/agy', 'bad\0path']) {
    const value = config(); value.backends.antigravity.command = command;
    assert.throws(() => resolveBackendSpecs(value), /AGY_EXECUTABLE/);
  }
  const value = config(); value.backends.codex.args = '--shell-string';
  assert.throws(() => resolveBackendSpecs(value), /argv array/);
});
