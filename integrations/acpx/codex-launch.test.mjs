import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configureCodexLaunch } from './codex-launch-config.mjs';

test('pure launch configuration isolates startup dependencies and the reverse MCP', () => {
  const original = { model: 'chosen', model_reasoning_effort: 'low', mcp_servers: {
    node_repl: { enabled: true, command: 'keep-node', env: { TEST: 'preserve' } },
    openaiDeveloperDocs: { enabled: true, url: 'https://example.invalid' },
    dsh: { command: 'node', enabled: true, args: ['server.mjs'] },
    other: { enabled: true, command: 'keep-other' },
  }, 'mcp_servers.node_repl.enabled': true, 'mcp_servers.openaiDeveloperDocs.enabled': true };
  const snapshot = structuredClone(original);
  const actual = configureCodexLaunch(original);
  assert.deepEqual(original, snapshot);
  assert.equal(actual.model, 'chosen');
  assert.equal(actual.model_reasoning_effort, 'low');
  assert.deepEqual(actual.mcp_servers.node_repl, { enabled: false, command: 'keep-node', env: { TEST: 'preserve' } });
  assert.deepEqual(actual.mcp_servers.openaiDeveloperDocs, { enabled: false, url: 'https://example.invalid' });
  assert.deepEqual(actual.mcp_servers.dsh, { command: 'node', enabled: false, args: ['server.mjs'] });
  assert.deepEqual(actual.mcp_servers.other, original.mcp_servers.other);
  const peer = configureCodexLaunch({'mcp_servers.codex-antigravity.enabled':true});
  assert.equal(peer.mcp_servers['codex-antigravity'].enabled,false);
  assert.ok(!Object.hasOwn(peer,'mcp_servers.codex-antigravity.enabled'));
  assert.equal(Object.hasOwn(actual, 'mcp_servers.node_repl.enabled'), false);
  assert.equal(Object.hasOwn(actual, 'mcp_servers.openaiDeveloperDocs.enabled'), false);
});
test('pure defaults are deterministic without environment mutation', () => {
  const before = { ...process.env };
  assert.deepEqual(configureCodexLaunch(''), { notify: [], mcp_servers: {
    node_repl: { enabled: false }, openaiDeveloperDocs: { enabled: false }, dsh: { enabled: false, command: '' },
    'codex-antigravity': { enabled: false, command: '' },
  } });
  assert.deepEqual(configureCodexLaunch({ notify: ['custom'] }).notify, ['custom']);
  assert.equal(JSON.stringify({ ...process.env }), JSON.stringify(before), 'configuration helper must not mutate environment');
  assert.deepEqual(configureCodexLaunch('{}'), configureCodexLaunch());
});
test('dotted fields and entire dotted server overrides cannot re-enable dsh', () => {
  const input = { mcp_servers: { dsh: { enabled: true, args: ['server.mjs'] }, 'dsh.enabled': true },
    'mcp_servers.dsh': { command: 'node', enabled: true }, 'mcp_servers.dsh.enabled': true,
    'mcp_servers.dsh.startup_timeout_sec': 30, 'mcp_servers.dsh-extra.enabled': true };
  const actual = configureCodexLaunch(JSON.stringify(input));
  assert.deepEqual(actual.mcp_servers.dsh, { command: 'node', args: ['server.mjs'], enabled: false });
  assert.equal(actual['mcp_servers.dsh'], undefined);
  assert.equal(actual['mcp_servers.dsh.enabled'], undefined);
  assert.equal(actual.mcp_servers['dsh.enabled'], undefined);
  assert.equal(actual['mcp_servers.dsh.startup_timeout_sec'], 30);
  assert.equal(actual['mcp_servers.dsh-extra.enabled'], true);
  assert.deepEqual(configureCodexLaunch(actual), actual);
  assert.deepEqual(configureCodexLaunch({ 'mcp_servers.dsh.url': 'https://example.invalid' }).mcp_servers.dsh, { enabled: false });
  assert.throws(() => configureCodexLaunch({ 'mcp_servers.dsh': true }));
  assert.throws(() => configureCodexLaunch({ mcp_servers: { dsh: [] } }));
});
test('invalid config fails closed without importing the launching adapter', () => {
  for (const value of ['no-json', 'null', '[]', 'true', '{"mcp_servers":[]}', '{"mcp_servers":{"node_repl":false}}']) {
    assert.throws(() => configureCodexLaunch(value));
  }
});
