import { inheritedEnvironment, workerKeys } from '../collab-core/launch-environment.mjs';
import { moduleFailure } from '../collaboration-mcp-core/runtime-module.mjs';
import { diagnosticJob } from '../collab-core/diagnostic.mjs';
import { Worker } from 'node:worker_threads';
import { senderFields, senderInstructions, senderObservation } from '../collaboration-mcp-core/sender.mjs';
import { isAbsolute, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { ERROR_CODES } from '../collab-core/projection.mjs';
import { accessField, authorizeExternalAccess, readOnlyInstructions } from '../collaboration-mcp-core/access.mjs';

const identity = {
  cwd: { type: 'string', description: 'Existing absolute project directory, never the MCP launch directory.' },
  session: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$', default: 'default' },
};
const selection = {
  model: { type: 'string', description: 'Exact native ID from antigravity_session catalog. Omit to retain the current choice.' },
  reasoning_effort: { type: 'string', description: 'Native thought_level value for that model. No fallback.' },
};
const actions = ['catalog', 'status', 'history', 'configure', 'close'];
const schema = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
export const antigravityTools = [
  { name: 'delegate_to_antigravity', description: 'Delegate a persistent Antigravity task. Returns a job receipt, not the answer. Use collab_wait/result. Reuse the same cwd and label for follow-ups. Specify model/effort on first send or when idle. Never retry or replace ambiguous sessions. ' + senderInstructions + ' ' + readOnlyInstructions,
    inputSchema: schema({ ...identity, ...selection, ...senderFields, requestId: { type: 'string', pattern: '^[a-zA-Z0-9_.:-]{1,128}$' }, prompt: { type: 'string', maxLength: 200000 },
      access: accessField, permissions: { type: 'string', enum: ['approve-reads', 'deny-all'], description: 'ACP approval policy, not an OS sandbox. approve-writes is only produced by explicit access:develop under the operator policy.' },
    }, ['cwd', 'prompt', 'requestId']) },
  { name: 'antigravity_session', description: 'catalog: inspect model and thought levels in a temporary ACP session without generation (optional model); history: recent jobs in cwd; status: inspect saved session; configure: change model and/or reasoning_effort in the same idle session without prompting; close: retire only on explicit request.',
    inputSchema: schema({ ...identity, ...selection, action: { type: 'string', enum: actions } }, ['cwd', 'action']) },
];
const fail = code => Object.assign(new Error(code), { code });
export const agySession = /^cdx-ag-[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
export async function project(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') || cwd.length > 4096) throw fail('INVALID_INPUT');
  const path = resolve(cwd);
  if (!(await stat(path).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }))?.isDirectory()) throw fail('INVALID_INPUT');
  return path;
}

// The dedicated worker and all its ACPX descendants receive a limited launch
// environment. No DSH provider keys, Codex overrides or arbitrary NODE_OPTIONS.
export function workerEnv(env, platform = process.platform) {
  const allowed = inheritedEnvironment(env, [...workerKeys, 'DSH_ACPX_PACKAGE_DIR'], platform);
  return { ...allowed, ...(env.DSH_COLLAB_DEBUG === '1' && { DSH_COLLAB_DEBUG: '1' }), DSH_COLLAB_CODEX_TO_AGY: '1' };
}
export function runAntigravity(input, { signal, onEvents, onSelection, standalone = false } = {}, WorkerClass = Worker) {
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const worker = new WorkerClass(new URL('./antigravity-worker.mjs', import.meta.url), {
      workerData: { ...input, standalone, diagnostic: diagnosticJob.getStore() }, env: workerEnv(process.env), execArgv: [], stdout: true, stderr: true,
    });
    worker.stdout.resume(); worker.stderr.resume();
    const abort = () => worker.postMessage('abort');
    signal?.addEventListener('abort', abort, { once: true });
    let response, failure, ready = false;
    worker.on('error', error => { failure = ready ? fail('SESSION_OUTCOME_UNKNOWN') : moduleFailure(error); });
    worker.on('message', msg => {
      if (msg.ready) { ready = true; return; }
      if (msg.events) {
        // Acknowledge only durable public batches; cancellation targets this turn.
        Promise.resolve().then(() => onEvents(msg.events)).then(() => worker.postMessage('ack'), () => worker.postMessage('failed'));
      } else if (msg.selection) onSelection?.(msg.selection);
      else response = msg;
    });
    worker.once('exit', code => {
      signal?.removeEventListener('abort', abort);
      if (failure) return reject(failure);
      if (code !== 0 || !response) return reject(fail('SESSION_OUTCOME_UNKNOWN'));
      if (response.error) {
        const code = ERROR_CODES.has(response.error) || ['INVALID_INPUT','SESSION_NOT_FOUND','SESSION_RETIRED'].includes(response.error) ? response.error : 'SESSION_OUTCOME_UNKNOWN';
        return reject(Object.assign(fail(code), { details: response.details, ...(response.beforeLaunch===true && {beforeLaunch:true}) }));
      }
      accept(response.result);
    });
  });
}

export async function dispatchAntigravity(name, args, { jobs, history, run, signal, projectAccess, sender, hostSessionId }) {
  if (name === 'delegate_to_antigravity' && args && typeof args === 'object' && !Array.isArray(args)) args = await authorizeExternalAccess('codex', 'antigravity', args, projectAccess);
  const tool = antigravityTools.find(t => t.name === name);
  const has = k => Object.hasOwn(args, k);
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args) ||
      tool.inputSchema.required.some(k => !has(k)) || Object.entries(args).some(([k,v]) =>
        !Object.hasOwn(tool.inputSchema.properties, k) || typeof v !== 'string' || !v.trim() || v.includes('\0'))) throw fail('INVALID_INPUT');
  const action = name === 'delegate_to_antigravity' ? 'send' : args.action;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(args.session ?? 'default') ||
      (name === 'antigravity_session' && !actions.includes(action)) ||
      (action === 'catalog' && has('session')) ||
      (has('model') && !['send','configure','catalog'].includes(action)) ||
      (has('reasoning_effort') && !['send','configure'].includes(action)) ||
      (action === 'configure' && !has('model') && !has('reasoning_effort')) ||
      [args.model, args.reasoning_effort].some(v => v && (v.length > 256 || v.startsWith('-') || v !== v.trim() || /[\x00-\x1f\x7f]/.test(v))) ||
      (action === 'send' && (args.prompt.length > 200000 || !/^[\w.:-]{1,128}$/.test(args.requestId) || !['approve-reads','approve-writes','approve-all','deny-all'].includes(args.permissions ?? 'approve-reads')))) throw fail('INVALID_INPUT');
  const cwd = await project(args.cwd), session = `cdx-ag-${args.session ?? 'default'}`;
  const id = { backend: 'antigravity', cwd, session };
  if (signal.aborted) throw fail('ABORTED');
  if (action === 'history') return history(cwd, has('session') ? session : undefined, id.backend);
  const choice = { ...(args.model && { model: args.model }), ...(args.reasoning_effort && { reasoningEffort: args.reasoning_effort }) };
  if (action === 'send') return jobs.send({ ...id, prompt: args.prompt, requestId: args.requestId,
    permissions: args.permissions ?? 'approve-reads', ...(Object.keys(choice).length && { executionConfig: choice }) }, senderObservation(args, sender, hostSessionId));
  const invoke = () => run({ ...id, action, ...(args.model && { model: args.model }), ...(args.reasoning_effort && { reasoning_effort: args.reasoning_effort }) }, { signal });
  if (action === 'catalog') {
    try { return await invoke(); }
    catch (error) {
      // Discovery uses a temporary session and never submits session/prompt.
      if (error?.code === 'SESSION_OUTCOME_UNKNOWN') throw fail('MODEL_CATALOG_UNAVAILABLE');
      throw error;
    }
  }
  if (action === 'status') return invoke();
  // Only cancellation observed before handing control to the worker is certain.
  // Return normally to release this reservation, then report the cancellation.
  const stopped = Symbol();
  const result = await jobs.withIdleChannel(id, () => signal.aborted ? stopped : invoke());
  if (result === stopped) throw fail('ABORTED');
  return result;
}
