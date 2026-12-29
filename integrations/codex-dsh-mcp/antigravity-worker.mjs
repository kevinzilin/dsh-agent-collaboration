import { diagnosticJob } from '../collab-core/diagnostic.mjs';
import { parentPort, workerData } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assertNotAborted, assertTurnRuntime, prepareTurnRunner, run, withSessionLock, delegatedAgyArgv } from '../../plugins/persistent-agents/runner.mjs';
import { authorizeFullApproval, authorizeWriteApproval } from '../collaboration-mcp-core/access.mjs';
import { standaloneAccess } from '../collaboration-mcp-core/project-grants.mjs';
import { withExternalLaunch } from '../../plugins/persistent-agents/external-health.mjs';
import { choices, modelCatalog } from '../collaboration-mcp-core/model-catalog.mjs';
import { operationCode, publicFailureDetails, publicSelection, taskFailureCode } from '../collab-core/projection.mjs';
import { RUNTIME_ERROR_CODES } from '../collab-core/error-codes.mjs';
import { publicWorkspaceHealth } from '../collab-core/observation-details.mjs';

const fail = code => Object.assign(new Error(code), { code });

// Separate private runner labels from journal/display labels. Persist the label
// before launching so an interrupted send can never be mistaken for a fresh one.
export async function boundOperation(input, root, invoke) {
  const { cwd, session, backend, action, signal } = input;
  const key = createHash('sha256').update(JSON.stringify([backend, cwd, session])).digest('hex');
  const path = join(root, key + '.json');
  let binding;
  try { binding = JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw fail('SESSION_MISMATCH'); }
  const fresh = binding === undefined;
  if (fresh) {
    if (action !== 'send') throw fail('SESSION_NOT_FOUND');
    invoke ??= await prepareTurnRunner();
    assertNotAborted(input);
    await mkdir(root, { recursive: true });
    binding = { name: 'cdx-ag-' + randomUUID(), key };
    await writeFile(path, JSON.stringify(binding), { flag: 'wx', mode: 0o600 });
  }
  invoke ??= run;
  if (binding?.key !== key || !/^cdx-ag-[a-f0-9-]{36}$/.test(binding.name)) throw fail('SESSION_MISMATCH');
  const id = { backend, cwd, session: binding.name, signal };
  if (!fresh) {
    let current;
    try { current = await invoke({ ...id, action: 'status' }); }
    catch (error) {
      // Only this read has run. A failed status probe never attempted a setter.
      if (!['configure','close'].includes(action) || RUNTIME_ERROR_CODES.includes(error?.code)) throw error;
      throw fail('SESSION_STATUS_UNKNOWN');
    }
    const saved = current.session;
    if (!saved?.recordId || !saved.nativeSessionId || saved.name !== id.session || saved.cwd !== cwd || saved.closed ||
        (binding.recordId && (saved.recordId !== binding.recordId || saved.nativeSessionId !== binding.nativeSessionId))) throw fail('SESSION_MISMATCH');
    if (action === 'status') return { backend, session, cwd, ownerStatus: current.status?.[0]?.status, ...choices(saved) };
  }
  if (action === 'send') {
    const value = await invoke({ ...input, ...id, autoEnsure: fresh });
    if ((value?.ok || value?.status==='failed') && value.recordId && value.nativeSessionId) {
      if (binding.recordId && (binding.recordId !== value.recordId || binding.nativeSessionId !== value.nativeSessionId)) throw fail('SESSION_OUTCOME_UNKNOWN');
      if (!binding.recordId) {
        try { await writeFile(path, JSON.stringify({ ...binding, recordId: value.recordId, nativeSessionId: value.nativeSessionId })); }
        catch { throw fail('SESSION_OUTCOME_UNKNOWN'); }
      }
    }
    return value;
  }
  const result = await invoke({ ...input, ...id, permissions: 'deny-all', timeout: 60 });
  if (action === 'close') return { backend, cwd, session, retired: true };
  return { backend, cwd, session, ...choices(result.session) };
}

export function sendResult(result) {
  const { ok, text, truncated, stopReason, warnings, eventWarning, eventGap, traceWarning } = result;
  const taskFailure = taskFailureCode(result);
  const reportedSelection = publicSelection(result.reportedSelection);
  const workspaceHealth = publicWorkspaceHealth(result.workspaceHealth);
  return { ok, text, truncated, stopReason, warnings, eventWarning, eventGap, traceWarning,
    ...(!ok && ['TURN_CANCELLED_AFTER_DENIAL','TURN_CANCELLED'].includes(result.error?.code) && {error:{code:result.error.code}}),
    ...(reportedSelection && { reportedSelection }),
    ...(taskFailure ? { taskFailure } : {}), ...(workspaceHealth ? { workspaceHealth } : {}) };
}

export function workerFailure(e) {
  const code = operationCode(e,'SESSION_OUTCOME_UNKNOWN');
  const details = publicFailureDetails(code,e?.details);
  const workspaceHealth = publicWorkspaceHealth(e?.details?.workspaceHealth);
  return { error: code, ...(e?.beforeLaunch===true && {beforeLaunch:true}),
    details: workspaceHealth ? { ...details, workspaceHealth } : details };
}

if (parentPort && workerData?.backend === 'antigravity' && process.env.DSH_COLLAB_CODEX_TO_AGY === '1') {
  parentPort.postMessage({ ready: true });
  const controller = new AbortController();
  const pending = [];
  parentPort.on('message', msg => {
    if (msg === 'abort') controller.abort();
    else if (msg === 'ack') pending.shift()?.resolve();
    else pending.shift()?.reject(fail('EVENT_PERSISTENCE_FAILED'));
  });
  const { standalone, diagnostic, ...input } = workerData;
  const a = { ...input, signal: controller.signal };
  if (a.action === 'send') a.onSelection = selection => parentPort.postMessage({ selection });
  if (a.action === 'send') a.onEvents = events => {
    const ack = Promise.withResolvers(); pending.push(ack); parentPort.postMessage({ events }); return ack.promise;
  };
  try {
    // Do not reserve a new session label for an unavailable execution module.
    if (a.action === 'send' || a.action === 'configure') assertTurnRuntime();
    const result = a.action === 'catalog' ? await modelCatalog(a, await delegatedAgyArgv(a.cwd)) : await withSessionLock(a, async () => {
      const root = join(homedir(), '.acpx', 'codex-antigravity');
      // Preserve the pre-binding guard and the runner's subsequent exact
      // session check. A rejected launcher must not strand a fresh binding.
      if (a.action === 'send') return withExternalLaunch(a, async () => {
        if (a.permissions === 'approve-writes') await authorizeWriteApproval('codex', 'antigravity', a.cwd, standalone ? standaloneAccess : undefined);
        else if (a.permissions === 'approve-all') await authorizeFullApproval(a.cwd, 'antigravity', standalone ? { projectAccess: standaloneAccess } : undefined, 'codex');
        return diagnosticJob.run(diagnostic, boundOperation, a, root);
      });
      await delegatedAgyArgv(a.cwd);
      return boundOperation(a, root);
    });
    parentPort.postMessage({ result: a.action === 'send' ? sendResult(result) : result });
  } catch (e) {
    parentPort.postMessage(workerFailure(e));
  }
  finally { parentPort.close(); }
}
