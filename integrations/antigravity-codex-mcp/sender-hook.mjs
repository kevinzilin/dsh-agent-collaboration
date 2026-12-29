import { json } from 'node:stream/consumers';
import { publicSelection } from '../collab-core/projection.mjs';

const dispatch = new Set(['delegate_to_codex', 'codex_send', 'collab_send', 'delegate_to_dsh']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function preToolUse(event, server = 'antigravity-codex') {
  if (event?.hookEventName !== 'PreToolUse') return {};
  const { name, args } = event.toolCall ?? {};
  if (typeof name !== 'string' || !object(args)) return {};
  const lazy = name === 'call_mcp_tool';
  const prefix = `mcp_${server}_`;
  if (lazy ? args.ServerName !== server : !name.startsWith(prefix)) return {};
  const tool = lazy ? args.ToolName : name.slice(prefix.length);
  const input = lazy ? args.Arguments : args;
  if (!object(input)) return {};

  if (!dispatch.has(tool)) return {};
  const model = publicSelection({ model: event.modelName })?.model;
  if (!model) return {};
  const patch = { sender_model: model };
  // Antigravity identifies thinking variants in the native ID, e.g. gemini-4-neon-high.
  const effort = /^(?:gemini|claude)-[a-z0-9.-]+-(low|medium|high|xhigh|max)$/.exec(model)?.[1];
  if (effort) patch.sender_reasoning_effort = effort;
  // Antigravity shallow-merges overwrite, so lazy calls must retain all nested arguments.
  return { overwrite: lazy ? { Arguments: { ...input, ...patch } } : patch };
}

let output;
try {
  output = JSON.stringify(preToolUse(await json(process.stdin), process.argv[2]));
} catch {
  output = '{}';
}
process.stdout.write(output + '\n');
