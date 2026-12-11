import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configureCodexLaunch } from './codex-launch-config.mjs';

test('pure launch configuration disables only two nested startup dependencies', () => {
  const original = { model: 'chosen', model_reasoning_effort: 'low', mcp_servers: {
    node_repl: { enabled: true, command: 'keep-node', env: { TEST: 'preserve' } },
    openaiDeveloperDocs: { enabled: true, url: 'https://example.invalid' },
    other: { enabled: true, command: 'keep-other' },
  }, 'mcp_servers.node_repl.enabled': true, 'mcp_servers.openaiDeveloperDocs.enabled': true };
  const snapshot = structuredClone(original);
  const actual = configureCodexLaunch(original);
  assert.deepEqual(original, snapshot);
  assert.equal(actual.model, 'chosen');
  assert.equal(actual.model_reasoning_effort, 'low');
  assert.deepEqual(actual.mcp_servers.node_repl, { enabled: false, command: 'keep-node', env: { TEST: 'preserve' } });
  assert.deepEqual(actual.mcp_servers.openaiDeveloperDocs, { enabled: false, url: 'https://example.invalid' });
  assert.deepEqual(actual.mcp_servers.other, original.mcp_servers.other);
  assert.equal(Object.hasOwn(actual, 'mcp_servers.node_repl.enabled'), false);
  assert.equal(Object.hasOwn(actual, 'mcp_servers.openaiDeveloperDocs.enabled'), false);
});
test('pure defaults are deterministic without environment mutation', () => {
  const before = { ...process.env };
  assert.deepEqual(configureCodexLaunch(''), { mcp_servers: {
    node_repl: { enabled: false }, openaiDeveloperDocs: { enabled: false },
  } });
  assert.equal(JSON.stringify({ ...process.env }), JSON.stringify(before), 'configuration helper must not mutate environment');
  assert.deepEqual(configureCodexLaunch('{}'), configureCodexLaunch());
});
test('invalid config fails closed without importing the launching adapter', () => {
  for (const value of ['no-json', 'null', '[]', 'true', '{"mcp_servers":[]}', '{"mcp_servers":{"node_repl":false}}']) {
    assert.throws(() => configureCodexLaunch(value));
  }
});
