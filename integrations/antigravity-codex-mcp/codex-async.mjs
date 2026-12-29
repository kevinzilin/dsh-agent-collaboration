import { isAbsolute, resolve } from 'node:path';
import { publicOperationError } from '../collab-core/projection.mjs';
import { randomUUID } from 'node:crypto';
import { senderFields, senderObservation } from '../collaboration-mcp-core/sender.mjs';
import { authorizeExternalAccess } from '../collaboration-mcp-core/access.mjs';
import { antigravityWaitInstructions } from '../collaboration-mcp-core/native-dsh.mjs';
const fail = (code, message) => Object.assign(new Error(message), { code });
export const codexConfigureTool = {
  name: 'codex_configure',
  description: 'Change model and/or reasoning effort in the same persistent Codex session while confirmed idle, preserving history. History itself is not a restriction. Running, unresolved or unhealthy sessions are rejected; a live but idle owner may need its short lease to expire. No new session or automatic fallback is allowed. Use codex_status to inspect actual configuration.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { cwd: { type: 'string' }, session: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' } }, required: ['cwd'] },
};
function parsed(args, configure = false) {
  const allowed = configure ? ['cwd', 'session', 'model', 'reasoning_effort'] : ['cwd', 'session', 'model', 'reasoning_effort', 'prompt', 'permissions', 'timeout', 'requestId', ...Object.keys(senderFields)];
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !allowed.includes(k))) throw fail('INVALID_INPUT', 'Unknown Codex fields.');
  if (typeof args.cwd !== 'string' || !isAbsolute(args.cwd) || args.cwd.includes('\0')) throw fail('INVALID_INPUT', 'Absolute project cwd required.');
  if (Object.hasOwn(args, 'session') && (typeof args.session !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(args.session))) throw fail('INVALID_INPUT', 'Invalid session label.');
  if (configure) codexSelection(args);
  if (!configure && (typeof args.prompt !== 'string' || !args.prompt.trim())) throw fail('INVALID_INPUT', 'Prompt required.');
  if (configure && args.model === undefined && args.reasoning_effort === undefined) throw fail('INVALID_INPUT', 'Supply model or reasoning_effort.');
  if (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || args.timeout < 10 || args.timeout > 1800)) throw fail('INVALID_INPUT', 'timeout must be 10..1800 seconds (observation hint only).');
  if (args.permissions !== undefined && !['deny-all', 'approve-reads', 'approve-writes', 'approve-all'].includes(args.permissions)) throw fail('INVALID_INPUT', 'Unsupported approval mode.');
  if (args.requestId !== undefined && (typeof args.requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(args.requestId))) throw fail('INVALID_INPUT', 'Invalid requestId.');
  return { cwd: resolve(args.cwd), session: `agy-${args.session ?? 'default'}` };
}
export function codexSelection({model,reasoning_effort}) {
  const executionConfig = {};
  for (const [key,value] of [['model',model],['reasoningEffort',reasoning_effort]]) {
    if (value===undefined) continue;
    if (typeof value!=='string' || !value || value.trim()!==value || value.startsWith('-') || value.length>256 || /[\x00-\x1f\x7f]/.test(value))
      throw fail('INVALID_INPUT',`Invalid ${key}.`);
    executionConfig[key]=value;
  }
  return Object.keys(executionConfig).length ? {executionConfig} : {};
}
export async function submitCodex(args, { service, projectAccess, hostSessionId }) {
  if (args && typeof args === 'object' && !Array.isArray(args)) args = await authorizeExternalAccess('antigravity', 'codex', args, projectAccess);
  const id = parsed(args);
  const selection=codexSelection(args);
  const job = await (await service()).send({ backend: 'codex', ...id, requestId: args.requestId ?? randomUUID(), prompt: args.prompt, permissions: args.permissions ?? 'approve-reads', timeout: args.timeout ?? 180, ...selection }, senderObservation(args, undefined, hostSessionId));
  return { ...job, agent: 'codex', persistent: true, asynchronous: true, answer: '', note: `Task admitted. ${antigravityWaitInstructions} MCP request cancellation does not cancel execution. Use collab_cancel for this job or codex_cancel for the active task in this session, then verify job state.` };
}
export async function configureCodex(args, { run, withSessionLock, service }) {
  const id = parsed(args, true);
  // A pair of read-only idle checks leaves a window for a new send. Reserve
  // the channel for the entire operation; acquisition order matches DSH.
  const jobs = await service();
  if (typeof jobs.withIdleChannel !== 'function') throw fail('CONFIGURATION_MISMATCH', 'Atomic idle-channel verification is unavailable.');
  const input = { backend: 'codex', ...id, action: 'configure', model: args.model, reasoning_effort: args.reasoning_effort, permissions: 'deny-all', timeout: 60 };
  try { return await jobs.withIdleChannel({backend:'codex',...id},()=>withSessionLock(input,()=>run(input))); }
  catch (e) {
    const safe = publicOperationError(e,'configure');
    throw Object.assign(fail(safe.code, safe.error), {details:safe.details});
  }
}
