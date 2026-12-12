import { isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
const fail = (code, message) => Object.assign(new Error(message), { code });
export const codexConfigureTool = {
  name: 'codex_configure',
  description: 'Change model and/or reasoning effort in the same persistent Codex session while confirmed idle, preserving history. History itself is not a restriction. Running, unresolved or unhealthy sessions are rejected; a live but idle owner may need its short lease to expire. No new session or automatic fallback is allowed. Use codex_status to inspect actual configuration.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { cwd: { type: 'string' }, session: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' } }, required: ['cwd'] },
};
function parsed(args, configure = false) {
  const allowed = configure ? ['cwd', 'session', 'model', 'reasoning_effort'] : ['cwd', 'session', 'model', 'reasoning_effort', 'prompt', 'permissions', 'timeout', 'requestId', 'include_summary', 'include_trace', 'trace_limit'];
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !allowed.includes(k))) throw fail('INVALID_INPUT', 'Unknown Codex fields.');
  if (typeof args.cwd !== 'string' || !isAbsolute(args.cwd) || args.cwd.includes('\0')) throw fail('INVALID_INPUT', 'Absolute project cwd required.');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(args.session ?? 'default')) throw fail('INVALID_INPUT', 'Invalid session label.');
  if (configure) codexSelection(args);
  if (!configure && (typeof args.prompt !== 'string' || !args.prompt.trim())) throw fail('INVALID_INPUT', 'Prompt required.');
  if (configure && args.model === undefined && args.reasoning_effort === undefined) throw fail('INVALID_INPUT', 'Supply model or reasoning_effort.');
  if (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || args.timeout < 10 || args.timeout > 1800)) throw fail('INVALID_INPUT', 'timeout must be 10..1800 seconds (observation hint only).');
  if (args.permissions !== undefined && !['deny-all', 'approve-reads'].includes(args.permissions)) throw fail('INVALID_INPUT', 'This persistent entry supports deny-all or approve-reads; unrestricted approvals require a separately authorized route.');
  if (args.requestId !== undefined && !/^[\w.:-]{1,128}$/.test(args.requestId)) throw fail('INVALID_INPUT', 'Invalid requestId.');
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
export async function submitCodex(args, { service }) {
  const id = parsed(args);
  const selection=codexSelection(args);
  const job = await (await service()).send({ backend: 'codex', ...id, requestId: args.requestId ?? randomUUID(), prompt: args.prompt, permissions: args.permissions ?? 'approve-reads', timeout: args.timeout ?? 180, ...selection });
  return { ...job, agent: 'codex', persistent: true, asynchronous: true, answer: '', note: 'Task admitted; not a completed answer. Poll collab_status/events/result or collab_wait using this jobId. Wait expiration or MCP request cancellation does not cancel execution; only explicit collab_cancel does. Do not resubmit after timeout.' };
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
    const codes = new Set(['CHANNEL_BUSY', 'SESSION_BUSY', 'SESSION_OWNER_ACTIVE', 'SESSION_STATUS_UNKNOWN', 'SESSION_OUTCOME_UNKNOWN', 'CONFIGURATION_MISMATCH', 'SESSION_MISMATCH', 'MODEL_NOT_ALLOWED', 'CONFIGURATION_PARTIAL', 'CONFIGURATION_UNKNOWN', 'CONFIGURATION_OUTCOME_UNKNOWN', 'ABORTED', 'TIMEOUT']);
    const code = codes.has(e?.code) ? e.code : 'CONFIGURATION_FAILED';
    throw fail(code, code === 'SESSION_OWNER_ACTIVE'
      ? 'The original Codex owner is still alive; this does not prove active generation. Wait for its idle lease (normally about 30s) to expire and inspect again. No replacement or generation was attempted.'
      : `Codex configuration was not confirmed (${code}). Inspect the original session; no replacement or generation was attempted.`);
  }
}
