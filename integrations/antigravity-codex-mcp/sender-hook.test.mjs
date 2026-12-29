import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./sender-hook.mjs', import.meta.url));
const server = 'antigravity-codex';
const root = resolve('项目 A');
const host = {
  hookEventName: 'PreToolUse', modelName: 'gemini-4-neon-high', workspacePaths: [root],
  cwd: resolve('other'), lastUserInput: 'must not be copied', conversationId: 'private',
};
const lazy = (tool, input, id = server) => ({
  name: 'call_mcp_tool', args: { ServerName: id, ToolName: tool, Arguments: input },
});
const eager = (tool, args, id = server) => ({ name: `mcp_${id}_${tool}`, args });
function run(event, ...options) {
  const result = spawnSync(process.execPath, [script, ...options], {
    input: typeof event === 'string' ? event : JSON.stringify(event), encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('PreToolUse preserves lazy arguments, overriding only this invocation’s sender', () => {
  const input = {
    prompt: '审查', cwd: root, requestId: 'r1', session: 'same', permissions: 'approve-reads',
    model: 'target-model', reasoning_effort: 'low', sender_model: 'other', sender_reasoning_effort: 'medium',
  };
  const patch = { sender_model: host.modelName, sender_reasoning_effort: 'high' };
  for (const tool of ['delegate_to_codex', 'codex_send', 'collab_send', 'delegate_to_dsh']) {
    assert.deepEqual(run({ ...host, toolCall: lazy(tool, input) }), {
      overwrite: { Arguments: { ...input, ...patch } },
    });
    assert.deepEqual(run({ ...host, toolCall: eager(tool, input) }), { overwrite: patch });
  }
});

test('only explicit native thinking variants add effort and server selection is exact', () => {
  const toolCall = eager('codex_send', { reasoning_effort: 'high' }, 'custom');
  assert.deepEqual(run({ ...host, toolCall }), {});
  for (const [modelName, effort] of [
    ['gemini-4-neon-xhigh', 'xhigh'], ['claude-opus-5-5-max', 'max'],
    ['gemini-4-neon'], ['custom-high'],
  ]) {
    assert.deepEqual(run({ ...host, modelName, toolCall }, 'custom'), {
      overwrite: { sender_model: modelName, ...(effort && { sender_reasoning_effort: effort }) },
    });
  }
});

test('monitor never converts the workspace fallback into explicit navigation', () => {
  const toolCall = lazy('collab_open_monitor', {});
  assert.deepEqual(run({ ...host, toolCall }), {});
  assert.deepEqual(run({ ...host, toolCall: eager('collab_open_monitor', {}) }), {});
  for (const input of [{ cwd: resolve('chosen') }, { jobId: 'specific' }])
    assert.deepEqual(run({ ...host, toolCall: lazy('collab_open_monitor', input) }), {});
  for (const workspacePaths of [[], [root, resolve('other')], ['relative']])
    assert.deepEqual(run({ ...host, workspacePaths, toolCall }), {});
});

test('unrelated tools, malformed input and missing or nonpublic models are silent no-ops', () => {
  const toolCall = lazy('collab_send', {});
  for (const event of [
    '{', { ...host, toolCall, hookEventName: 'PostToolUse' }, { ...host, toolCall, modelName: undefined },
    { ...host, toolCall, modelName: 'https://example.invalid' },
    ...[lazy('collab_send', {}, 'other'), lazy('collab_send', '{}'), lazy('codex_exec', {}),
      eager('collab_send_extra', {}), eager('collab_send', {}, server + '_copy')].map(call => ({ ...host, toolCall: call })),
  ]) assert.deepEqual(run(event), {});
});
