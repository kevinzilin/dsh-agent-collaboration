import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const MODES = Object.freeze({ 'read-only': ['read-only', 'ask'], 'workspace-write': ['workspace-write', 'ask'], 'danger-full-access': ['danger-full-access', 'never'] });
const fail = (suffix, message) => Object.assign(new Error(message), { code: `DSH_ACP_CONTROL_${suffix}` });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const required = (value, name) => { if (typeof value !== 'function') throw fail('INVALID', `Required native capability missing: ${name}.`); };

async function physicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw fail('INVALID', 'An absolute workspace directory is required.');
  try { const canonical = await realpath(path); if (!(await stat(canonical)).isDirectory()) throw new Error(); return canonical; }
  catch { throw fail('MISMATCH', 'Workspace directory cannot be verified.'); }
}

/** Trusted Host adapter, not an ACP protocol extension. No model calls or disk policy edits. */
export function createNativeControl({ ctx, permissionModes, canonicalize = physicalDirectory }) {
  if (ctx?.profileContext?.name !== 'acp') throw fail('DENIED', 'Native control is restricted to the ACP profile.');
  for (const [fn, name] of [[ctx.agents?.get, 'agents.get'], [ctx.permissionPresets?.catalog, 'permissionPresets.catalog'], [ctx.permissionPresets?.resolve, 'permissionPresets.resolve'], [ctx.permissionPresets?.set, 'permissionPresets.set'], [ctx.permissionPresets?.current, 'permissionPresets.current'], [ctx.sandboxPolicy?.resolve, 'sandboxPolicy.resolve'], [ctx.approval?.overrideOf, 'approval.overrideOf'], [ctx.sessions?.flush, 'sessions.flush'], [ctx.jobs?.list, 'jobs.list'], [ctx.subagents?.listDescendants, 'subagents.listDescendants']]) required(fn, name);
  if (!Array.isArray(permissionModes) || !permissionModes.length || permissionModes.length > 3 || new Set(permissionModes).size !== permissionModes.length || permissionModes.some(mode => !Object.hasOwn(MODES, mode))) throw fail('INVALID', 'Trusted launch must supply an exact permission-mode allowlist.');
  const allowed = new Set(permissionModes), bound = new Map(); let disposed = false;
  function validatePreset(mode) {
    if (!allowed.has(mode)) throw fail('DENIED', 'Permission mode is outside this launch authorization.');
    const spec = ctx.permissionPresets.resolve(mode);
    if (!ctx.permissionPresets.catalog().options.some(option => option.value === mode) || spec.sandbox !== MODES[mode][0] || spec.approval !== MODES[mode][1]) throw fail('DENIED', 'Native permission preset differs from its authorized meaning.');
  }
  for (const mode of allowed) validatePreset(mode);
  function identity(sessionId) {
    if (disposed) throw fail('UNKNOWN', 'Control channel is closed.');
    const entry = bound.get(sessionId), agent = ctx.agents.get(sessionId);
    if (!entry || !agent || agent !== entry.agent || agent.session !== entry.session || agent.id !== sessionId || agent.session.id !== sessionId) throw fail('MISMATCH', 'No exact live bound ACP session.');
    return entry;
  }
  function snapshot(entry) {
    const policy = ctx.sandboxPolicy.resolve({ session: entry.session });
    const approvalPolicy = ctx.approval.overrideOf(entry.session) ?? ctx.approval.config?.policy ?? 'ask';
    const permissionMode = ctx.permissionPresets.current(entry.session);
    const tuple = MODES[permissionMode];
    const spec = tuple && ctx.permissionPresets.resolve(permissionMode);
    if (!tuple || !ctx.permissionPresets.catalog().options.some(option => option.value === permissionMode) || spec.sandbox !== tuple[0] || spec.approval !== tuple[1] || policy.mode !== tuple[0] || approvalPolicy !== tuple[1]) throw fail('DENIED', 'Actual native permission preset has an unsupported meaning.');
    return { sessionId: entry.session.id, cwd: entry.session.header.cwd, permissionMode, sandboxMode: policy.mode, approvalPolicy };
  }
  async function verifyWorkspace(entry, cwd) {
    if (await canonicalize(cwd) !== entry.canonical || await canonicalize(entry.session.header.cwd) !== entry.canonical || await canonicalize(ctx.sandboxPolicy.resolve({ session: entry.session }).workspaceRoot) !== entry.canonical) throw fail('MISMATCH', 'Session and execution workspace do not match the bound workspace.');
  }
  function noPending(agent) {
    if (agent.status !== 'idle' || !agent.inbox || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) throw fail('BUSY', 'Session has active or queued work.');
  }
  function noJobs(id) {
    const jobs = ctx.jobs.list(id);
    if (!Array.isArray(jobs) || jobs.some(job => !['completed', 'killed', 'failed'].includes(job.status))) throw fail('BUSY', 'Session has active or stopping jobs.');
    // A failed producer may have left resources alive; do not claim safe revocation.
    if (jobs.some(job => job.status === 'failed')) throw fail('BUSY', 'Failed job resource release must be resolved before changing permissions.');
  }
  async function quietTree(entry, signal) {
    noPending(entry.agent); noJobs(entry.session.id);
    const descendants = await ctx.subagents.listDescendants(entry.session.id, signal);
    if (!Array.isArray(descendants)) throw fail('UNKNOWN', 'Descendant state is unavailable.');
    for (const row of descendants) {
      // Deliberately conservative: resident children retain independent pinned policy.
      if (row.kind !== 'child' || row.mode === 'external' || row.activity !== 'inactive' || ctx.agents.get(row.id)) throw fail('BUSY', 'Descendant activity or independent policy prevents this switch.');
      noJobs(row.id);
    }
    noPending(entry.agent); noJobs(entry.session.id);
  }
  return {
    async dispatch(method, params) {
      const keys = method === 'configure' ? ['sessionId', 'cwd', 'permissionMode'] : ['sessionId', 'cwd'];
      if (!['bind', 'get', 'configure'].includes(method) || !exact(params, keys) || typeof params.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(params.sessionId) || typeof params.cwd !== 'string' || (method === 'configure' && typeof params.permissionMode !== 'string')) throw fail('INVALID', 'Invalid control request.');
      if (disposed) throw fail('UNKNOWN', 'Control channel is closed.');
      if (method === 'bind') {
        const agent = ctx.agents.get(params.sessionId);
        if (!agent || agent.id !== params.sessionId || agent.session?.id !== params.sessionId || agent.session.header.origin === 'subagent') throw fail('MISMATCH', 'ACP session is not a live root.');
        if (bound.size >= 1024 && !bound.has(params.sessionId)) throw fail('DENIED', 'Control binding capacity reached.');
        const previous = bound.get(params.sessionId);
        const entry = { agent, session: agent.session, canonical: await canonicalize(params.cwd) };
        if (previous && previous.canonical !== entry.canonical) throw fail('MISMATCH', 'A session binding cannot change its workspace.');
        // Explicit trusted bind after native close/resume may replace the old Agent object.
        await verifyWorkspace(entry, params.cwd);
        if (ctx.agents.get(params.sessionId) !== agent) throw fail('MISMATCH', 'Session changed during binding.');
        bound.set(params.sessionId, entry);
        return snapshot(entry);
      }
      const entry = identity(params.sessionId);
      if (method === 'get') { await verifyWorkspace(entry, params.cwd); identity(params.sessionId); return snapshot(entry); }
      validatePreset(params.permissionMode);
      required(entry.agent.runMaintenance, 'agent.runMaintenance');
      let started = false, mutated = false;
      try {
        return await entry.agent.runMaintenance(async signal => {
          started = true; signal.throwIfAborted();
          await verifyWorkspace(entry, params.cwd); await quietTree(entry, signal);
          signal.throwIfAborted(); identity(params.sessionId); validatePreset(params.permissionMode);
          mutated = true; // setters append multiple durable events: failures are never claimed atomic.
          ctx.permissionPresets.set(entry.session, params.permissionMode);
          await ctx.sessions.flush(entry.session);
          signal.throwIfAborted(); identity(params.sessionId);
          const actual = snapshot(entry);
          if (actual.permissionMode !== params.permissionMode || actual.sandboxMode !== MODES[params.permissionMode][0] || actual.approvalPolicy !== MODES[params.permissionMode][1]) throw fail('UNKNOWN', 'Native permission readback did not match.');
          return actual;
        });
      } catch (error) {
        if (mutated) throw fail('UNKNOWN', 'Permission mutation or persistence outcome is uncertain; inspect before retrying.');
        if (!started) throw fail('BUSY', 'Session is not available for exclusive idle maintenance.');
        if (error?.code?.startsWith('DSH_ACP_CONTROL_')) throw error;
        throw fail('UNKNOWN', 'Native session readiness could not be verified.');
      }
    },
    dispose() { disposed = true; bound.clear(); },
  };
}

/** Bounded private duplex NDJSON carrier. Never writes protocol or diagnostics to stdout. */
export function serveControl(stream, control, { maxFrameBytes = 16384, writeFrame = frame => stream.write(frame) } = {}) {
  let buffer = '', closed = false, queued = 0, tail = Promise.resolve();
  const close = () => { if (closed) return; closed = true; control.dispose(); stream.destroy(); };
  stream.setEncoding('utf8');
  const respond = value => { if (!closed) writeFrame(JSON.stringify(value) + '\n'); };
  const accept = line => {
    if (++queued > 64) return close();
    tail = tail.then(async () => {
      if (closed) return;
      let request;
      try {
        request = JSON.parse(line);
        if (!exact(request, ['jsonrpc', 'id', 'method', 'params']) || request.jsonrpc !== '2.0' || !Number.isSafeInteger(request.id) || request.id < 0) throw fail('INVALID', 'Invalid control frame.');
        const result = await control.dispatch(request.method, request.params);
        respond({ jsonrpc: '2.0', id: request.id, result });
      } catch (error) {
        if (!Number.isSafeInteger(request?.id)) return close();
        const known = /^DSH_ACP_CONTROL_(BUSY|DENIED|MISMATCH|INVALID|UNKNOWN)$/.test(error?.code ?? '');
        respond({ jsonrpc: '2.0', id: request.id, error: { code: known ? error.code : 'DSH_ACP_CONTROL_UNKNOWN', message: known ? error.message : 'Native control failed.' } });
      }
    }).catch(close).finally(() => { queued--; });
  };
  stream.on('data', chunk => {
    if (closed) return;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > maxFrameBytes) return close();
      accept(line); if (closed) return;
    }
    if (Buffer.byteLength(buffer) > maxFrameBytes) close();
  });
  stream.on('error', close); stream.on('end', close); stream.on('close', close);
  return close;
}
