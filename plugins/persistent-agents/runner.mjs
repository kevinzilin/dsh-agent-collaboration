import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { validateApprovalMode } from './approval-mode.mjs';
import { RUNTIME_ERROR_CODES } from '../../integrations/collab-core/error-codes.mjs';
import { bindRuntimeModule, moduleFailure } from '../../integrations/collaboration-mcp-core/runtime-module.mjs';
import { saveTrace, readTrace } from './trace-store.mjs';
import { cancelActiveJob } from './cancel-job.mjs';
import { withActivationAdmission } from './activation-control.mjs';
import { classifyExternalError } from './configuration-error.mjs';
import { noMcp, protectedConfig, withExternalLaunch } from './external-health.mjs';
// Bind the execution code to this runner's module graph at startup. Native
// dependencies, sessions and project grants are still resolved per request.
const lifecycle = await bindRuntimeModule(import('./turn-lifecycle.mjs'), [
  'ensureSession', 'configureSession', 'sendTurn', 'closeSession',
  'getSessionStatus', 'getSessionHistory', 'withSessionLock', 'summarizeRecord',
]);

export function assertTurnRuntime() {
  lifecycle();
}

// Verify the bound module before the worker reserves a delegated label.
export async function prepareTurnRunner() {
  assertTurnRuntime();
  return input => run(input);
}

export function classifyCliError(value) {
  const result = classifyExternalError(value);
  return result && [result.code, result.message];
}

export { noMcp, protectedConfig };
function delegatedAntigravity(a) {
  const delegated = process.env.DSH_COLLAB_CODEX_TO_AGY === '1';
  const reserved = a.backend === 'antigravity' && /^cdx-ag-/i.test(a.session);
  if (delegated !== reserved || (delegated && (
    !/^cdx-ag-[a-zA-Z0-9_-]+$/.test(a.session) || !isAbsolute(a.cwd) ||
    !['ensure','status','send','configure','close'].includes(a.action) ||
    (a.permissions === 'approve-all' && a.action !== 'send')
  ))) throw Object.assign(new Error('Invalid Codex-to-Antigravity runner scope or permissions'), {code:'INVALID_INPUT'});
  return delegated;
}
// Model discovery runs in the same dedicated child as delegated turns. Expose
// just the validated launcher, never the rest of the user's CLI configuration.
export async function delegatedAgyArgv(cwd) {
  if (process.env.DSH_COLLAB_CODEX_TO_AGY !== '1' || typeof cwd !== 'string' || !isAbsolute(cwd)) {
    throw Object.assign(new Error('Delegated Antigravity process and absolute cwd required'), {code:'INVALID_INPUT'});
  }
  try {
    const cfg = await protectedConfig({ cwd, backend:'antigravity' });
    return [...cfg.agents.antigravity.argv];
  } catch (error) {
    if (RUNTIME_ERROR_CODES.includes(error?.code)) throw moduleFailure(error);
    throw Object.assign(new Error('Delegated Antigravity launcher preflight failed'), {code:'CONFIGURATION_MISMATCH'});
  }
}
// Discovery and one-shot calls use the same protected launch checks as sends.
export async function codexCatalogArgv(cwd) {
  const { argv } = await withExternalLaunch({ cwd, backend:'codex' }, cfg => cfg.agents.codex);
  return argv;
}
export function validate(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('Input object required');
  if (['argv', 'expectedSelection', 'expectedIdentity'].some(key => Object.hasOwn(a, key))) {
    throw Object.assign(new Error('Launch and selection bindings are internal only'), {code:'INVALID_INPUT'});
  }
  if (a.stream !== undefined && typeof a.stream !== 'boolean') throw new Error('stream must be boolean');
  if (a.stream === true && a.action !== 'send') throw new Error('stream is only supported for send');
  if (a.onEvent !== undefined && typeof a.onEvent !== 'function') throw new Error('onEvent must be a function');
  if (a.onEvents !== undefined && typeof a.onEvents !== 'function') throw new Error('onEvents must be a function');
  if (a.onSelection !== undefined && typeof a.onSelection !== 'function') throw new Error('onSelection must be a function');
  if (a.signal !== undefined && (typeof a.signal?.addEventListener !== 'function' || typeof a.signal?.aborted !== 'boolean')) throw new Error('signal must be an AbortSignal');
  if (!['codex','antigravity'].includes(a.backend)) throw new Error('Invalid backend');
  if (!['ensure','configure','send','status','history','trace','summary','close','cancel'].includes(a.action)) throw new Error('Invalid action');
  if (a.session === undefined) a.session = 'default';
  if (typeof a.session !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(a.session)) {
    throw Object.assign(new Error('session must be 1-64 letters/digits/_/-'), {code:'INVALID_INPUT'});
  }
  if (typeof a.cwd !== 'string' || !a.cwd) throw new Error('cwd required');
  if (a.action === 'send' && (typeof a.prompt !== 'string' || !a.prompt.trim())) throw new Error('prompt required');
  if (a.autoEnsure !== undefined && typeof a.autoEnsure !== 'boolean') throw new Error('autoEnsure must be boolean');
  if(a.requestId!==undefined && (typeof a.requestId!=='string'|| !/^[\w.:-]{1,128}$/.test(a.requestId)))throw new Error('Invalid requestId');
  if(a.executionConfig!==undefined){
    const c=a.executionConfig;
    if(a.action!=='send'||!c||typeof c!=='object'||Array.isArray(c)||!Object.keys(c).length||Object.keys(c).some(k=>!['model','reasoningEffort'].includes(k))||Object.values(c).some(v=>typeof v!=='string'||!v.trim()||v!==v.trim()||v.startsWith('-')||v.length>256||/[\x00-\x1f\x7f]/.test(v)))throw new Error('Invalid executionConfig');
  }
  for (const key of ['model','reasoning_effort','mode']) if (a[key] !== undefined && (typeof a[key] !== 'string' || !a[key].trim() || a[key].startsWith('-'))) throw new Error('Invalid '+key);
  if (a.action==='send' && ['model','reasoning_effort','mode'].some(k=>a[k]!==undefined)) throw new Error('Use configure before send');
  if (a.mode !== undefined) throw new Error('Mode changes are not exposed: this backend does not provide reliable live mode confirmation. Approval policy is not a sandbox.');
  validateApprovalMode(a.permissions);
  delegatedAntigravity(a);
  const hasChoice = a.model !== undefined || a.reasoning_effort !== undefined;
  if (a.action === 'ensure' && hasChoice) throw new Error('Use configure after ensure');
  if (a.action === 'configure' && !hasChoice) {
    throw Object.assign(new Error('Provide model or reasoning_effort'), {code:'INVALID_INPUT'});
  }
  if (a.timeout !== undefined && (!Number.isInteger(a.timeout)||a.timeout<10||a.timeout>1800)) throw new Error('timeout must be 10..1800 seconds');
  if (a.executionTimeout !== undefined && (!Number.isInteger(a.executionTimeout)||a.executionTimeout<10||a.executionTimeout>86400)) throw new Error('executionTimeout must be 10..86400 seconds');
  if (a.limit !== undefined && (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > 100)) throw new Error('limit must be 1..100');
}
export function summarizeShow(row) {
  return lifecycle().summarizeRecord(row);
}

export function assertNotAborted(a) {
  if (a.signal?.aborted) throw Object.assign(new Error('Operation aborted before launch admission'), { code: 'ABORTED', beforeLaunch:true });
}
export function serializeError(error) {
  return { ok: false, code: error?.code ?? 'RUNNER_FAILED', error: error?.message ?? String(error), details: error?.details ?? null };
}
export function outputFrame(type, value, stream = false) {
  if (!stream) return value;
  if (type === 'error') return { schemaVersion: 1, type, error: { code: value.code, message: value.error, details: value.details } };
  return { schemaVersion: 1, type, [type]: value };
}
async function persistTrace(a,value,deps) {
  if (!value?.traceAvailable) return;
  if (a.permissions==='approve-all') {
    value.traceWarning='Trace not persisted for approve-all; a stored trace may belong to an earlier turn.';
    return;
  }
  try { await (deps.saveTrace??saveTrace)(a,value); }
  catch { value.traceWarning='Trace persistence was unavailable; the execution result remains unverified.'; }
}
// Retain the positional API used by host adapters. No caller-supplied command
// executor participates in launch admission or native session management.
export async function run(a, _execute, deps = {}) {
  validate(a);
  assertNotAborted(a);
  switch (a.action) {
    case 'cancel':
      return cancelActiveJob(a, deps);
    case 'trace':
    case 'summary':
      return (deps.readTrace ?? readTrace)(a);
  }

  const runtime = deps.lifecycle ?? lifecycle();
  switch (a.action) {
    case 'status': {
      const result = await runtime.getSessionStatus(a, deps);
      // Windows storage folds case, while the worker compares its original
      // binding literally. Preserve the spelling only for the same workspace.
      if (process.platform === 'win32' && result.session?.cwd === a.cwd.toLowerCase()) {
        return { ...result, session: { ...result.session, cwd: a.cwd } };
      }
      return result;
    }
    case 'history':
      return runtime.getSessionHistory(a, deps);
  }

  return withExternalLaunch(a, async cfg => {
    const input = { ...a, argv: cfg.agents[a.backend].argv };
    switch (input.action) {
      case 'ensure':
        return runtime.ensureSession(input, deps);
      case 'configure':
        return runtime.configureSession(input, deps);
      case 'close':
        return runtime.closeSession(input, deps);
      case 'send':
        try {
          const result = await runtime.sendTurn(input, deps);
          await persistTrace(input, result, deps);
          return result;
        } catch (error) {
          await persistTrace(input, error?.details, deps);
          // The lifecycle wraps post-initialization disconnects as uncertain
          // outcomes. Only initialization propagates a bare transport error.
          if (error?.code === 'ACP_DISCONNECTED' && !error.details) {
            throw Object.assign(new Error('Agent initialization failed'), {code:'AGENT_STARTUP_FAILED'});
          }
          throw error;
        }
    }
  }, deps);
}

export async function withSessionLock(a, fn, deps = {}) {
  validate(a);
  assertNotAborted(a);
  if (!['ensure','configure','send','close'].includes(a.action)) return fn();
  return lifecycle().withSessionLock(a, fn, deps);
}

export function writeFrame(frame) {
  return new Promise((resolve, reject) => process.stdout.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve()));
}
// Injectable wire boundary: tests exercise actual frames without HOME locks,
// installed runtime imports, ACP subprocesses, or user trace writes.
export async function handleRequest(line, options = {}) {
  const write = options.write ?? writeFrame;
  let stream = false;
  try {
    const a = JSON.parse(line);
    // Validate serialized input BEFORE replacing fields. A caller may not smuggle
    // an onEvent/signal object or truthy string into the in-memory API.
    validate(a);
    if (['approve-all', 'approve-writes'].includes(a.permissions)) throw Object.assign(new Error('Write approval requires the admission worker.'), { code:'PROJECT_ACCESS_DENIED' });
    if (a.signal !== undefined || a.onEvent !== undefined || a.onEvents !== undefined) throw new Error('signal/onEvent/onEvents are in-memory only');
    stream = a.stream === true;
    a.signal = options.signal;
    if (stream) a.onEvent = event => write(outputFrame('event', event, true));
    const dispatch=()=>(options.withSessionLock ?? withSessionLock)(a, () => (options.run ?? run)(a));
    const result = ['ensure','configure','close'].includes(a.action)
      ? await (options.withActivationAdmission??withActivationAdmission)(a,dispatch)
      : await dispatch();
    await write(outputFrame('result', result, stream));
    return true;
  } catch (error) {
    await write(outputFrame('error', serializeError(error), stream));
    return false;
  }
}
export function serveRequest(handle) {
 const controller=new AbortController();const rl=createInterface({input:process.stdin});let started=false;
 rl.on('line',line=>{
  if(started){try{if(JSON.parse(line).cancel===true)controller.abort()}catch{}return;}
  if(!line.trim())return;started=true;
  handle(line,{signal:controller.signal}).then(ok=>{if(!ok)process.exitCode=1;})
   .catch(()=>{process.exitCode=1;}) // A broken stdout cannot carry another error frame.
   .finally(()=>{rl.close();process.stdin.destroy();});
 });
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)serveRequest(handleRequest);
