import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex, duplexPair } from 'node:stream';
import { createNativeControl, serveControl } from './runtime.mjs';
import { createControlClient } from '../../integrations/dsh-acp/control-client.mjs';

function fixture() {
  const state = { mode: 'workspace-write', approval: 'ask', preset: 'workspace-write', flushes: 0, writes: 0, descendants: [], jobs: [], lock: false };
  const session = { id: 'session-1', header: { cwd: '/workspace' } };
  const agent = { id: session.id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, async runMaintenance(fn) { if (state.lock || this.status !== 'idle') throw new Error('busy'); state.lock = true; try { return await fn(new AbortController().signal); } finally { state.lock = false; } } };
  const specs = { 'read-only': { sandbox: 'read-only', approval: 'ask' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' }, 'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } };
  const ctx = { profileContext: { name: 'acp' }, agents: { get: id => id === session.id ? agent : undefined }, permissionPresets: { catalog: () => ({ options: Object.keys(specs).map(value => ({ value })) }), resolve: mode => specs[mode], current: () => state.preset, set(s, mode) { assert.equal(s, session); state.writes++; state.preset = mode; state.mode = specs[mode].sandbox; state.approval = specs[mode].approval; } }, sandboxPolicy: { resolve: () => ({ mode: state.mode, workspaceRoot: '/workspace' }) }, approval: { overrideOf: () => state.approval, config: { policy: 'ask' } }, sessions: { flush: async () => { state.flushes++; } }, jobs: { list: () => state.jobs }, subagents: { listDescendants: async () => state.descendants } };
  const options = { ctx, permissionModes: ['read-only', 'workspace-write'], canonicalize: async p => p === '/alias' ? '/workspace' : p };
  return { state, session, agent, ctx, options, control: createNativeControl(options), params: { sessionId: session.id, cwd: '/workspace' } };
}
const code = suffix => ({ code: `DSH_ACP_CONTROL_${suffix}` });

test('only the bound native turn error supplies a structured authentication receipt', async () => {
  const { control, params, session } = fixture();
  await control.dispatch('bind', params);
  session.seq = 19;
  const event = { type: 'turn/end', seq: 19, data: { reason: { kind: 'error',
    error: { code: 'AUTH', status: 401, message: 'PRIVATE INVALID_API_KEY', requestId: 'PRIVATE' } } } };
  control.observeTurn({ ...session }, event);
  assert.equal((await control.dispatch('get', params)).authSeq, undefined);
  control.observeTurn(session, event);
  const receipt = await control.dispatch('get', params);
  assert.equal(receipt.authSeq, 19);
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|API_KEY/);
  control.observeTurn(session, { type: 'turn/start', data: {} });
  assert.equal((await control.dispatch('get', params)).authSeq, undefined);
  event.data.reason.error.code = 'OTHER';
  control.observeTurn(session, event);
  assert.equal((await control.dispatch('get', params)).authSeq, undefined);
});

const root = 'C:\\project (test)';
const unknown = { status: 'unknown', code: 'WORKSPACE_PROBE_UNKNOWN' };
const failed = { status: 'runtime-error', code: 'WORKSPACE_PROBE_FAILED' };
const blocked = { status: 'permission-blocked', code: 'WINDOWS_WORKSPACE_GRANT_DENIED' };
async function probeFixture(overrides = {}) {
  const f = fixture();
  const { state, session, ctx } = f;
  session.header = { id: session.id, cwd: root }; f.params.cwd = root;
  Object.assign(state, { specs: [], kills: 0, description: { runner: 'windows-acl', enforcement: 'partial' } });
  ctx.sandboxPolicy.resolve = request => {
    assert.deepEqual(Object.keys(request), ['session']); assert.equal(request.session, session);
    return state.policy = { mode: state.mode, workspaceRoot: root, sessionId: session.id, ...state.override };
  };
  class LocalSandboxProvider {
    describe() { return state.description; }
    confine() {}
  }
  class LocalSubprocessRuntime { spawn() {} }
  class SandboxPwshExecutor {
    ctx = { sandbox: new LocalSandboxProvider(), subprocess: new LocalSubprocessRuntime() };
    program = { dialect: 'pwsh', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' };
    sandboxMode = 'read-only';
    confine() {} executeArgv() {}
    argv(spec) {
      return state.argv ?? [this.program.executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' + spec.command];
    }
    resolve(request) { return { ...request, ...state.specOverride }; }
    async execute(spec) {
      state.specs.push(spec); state.inMaintenance = state.lock; state.samePolicy = spec.sandboxPolicy === state.policy;
      await Promise.resolve(); state.lateChange?.(); state.finalArgv = this.argv(spec);
      if (state.spawnFailure) throw state.spawnFailure;
      const success = { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: spec.timeoutMs,
        stdout: { text: `${spec.command.slice(1, -1)}\r\n`, truncated: false }, stderr: { text: '', truncated: false },
        sandbox: { mode: 'workspace-write', denied: false, enforcement: 'partial' } };
      return { kill() { state.kills++; }, result() { return state.result ? state.result(success) : success; } };
    }
  }
  f.shell = new SandboxPwshExecutor(); ctx.getShell = () => f.shell;
  const loadProviders = () => ({ shell: SandboxPwshExecutor, sandbox: LocalSandboxProvider, subprocess: LocalSubprocessRuntime });
  const inspectPath = path => ({ real: path, stat: { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => true } });
  f.control = createNativeControl({ ...f.options, platform: 'win32', loadProviders, inspectPath, ...overrides });
  f.probe = () => f.control.dispatch('probe', f.params);
  await f.control.dispatch('bind', f.params);
  return f;
}

test('probe runs a fresh literal only with the exact live policy under idle maintenance', async () => {
  const f = await probeFixture();
  for (let i = 0; i < 2; i++) assert.deepEqual(await f.probe(), { status: 'healthy' });
  const [first, second] = f.state.specs;
  assert.match(first.command, /^'dsh-[a-f0-9]{32}'$/); assert.notEqual(first.command, second.command);
  assert.equal(first.workdir, root); assert.equal(first.onExpiry, 'kill'); assert.equal(first.timeoutMs, 10000);
  assert.equal(first.stdin, undefined); assert.equal(first.env, undefined); assert.equal(first.signal.aborted, false);
  assert.ok(f.state.inMaintenance && f.state.samePolicy); assert.equal(f.state.writes + f.state.flushes, 0);
});

test('probe refuses extra fields, wrong platform, unauthorized, stale, busy and mismatched roots before execute', async () => {
  for (const key of ['command', 'script', 'permissionMode', 'sandboxPolicy', 'env', 'timeoutMs', 'mode', 'platform']) {
    const f = await probeFixture(); f.params[key] = 'ignored'; await assert.rejects(f.probe(), code('INVALID'));
    assert.equal(f.state.specs.length, 0);
  }
  for (const options of [{ platform: 'linux' }, { permissionModes: ['read-only'] }]) {
    const f = await probeFixture(options); await assert.rejects(f.probe(), code('DENIED')); assert.equal(f.state.specs.length, 0);
  }
  for (const [reason, change] of [
    ['MISMATCH', f => { f.params.sessionId = 'unknown'; }], ['MISMATCH', f => { f.params.cwd = 'C:\\other'; }],
    ['MISMATCH', f => { f.state.override = { sessionId: 'other' }; }], ['MISMATCH', f => { f.state.override = { workspaceRoot: 'C:\\other' }; }],
    ['MISMATCH', f => { f.ctx.agents.get = () => ({ ...f.agent }); }], ['MISMATCH', f => { f.session.header.id = 'other'; }],
    ['DENIED', f => { f.state.preset = f.state.mode = 'read-only'; }], ['DENIED', f => { f.state.mode = 'danger-full-access'; }],
    ['DENIED', f => { f.state.approval = 'never'; }], ['DENIED', f => { f.state.approval = undefined; f.ctx.approval.config.policy = 'never'; }],
    ['BUSY', f => { f.state.lock = true; }], ['BUSY', f => { f.agent.inbox.nextTurn.push({}); }],
    ['BUSY', f => { f.state.jobs = [{ status: 'running' }]; }], ['BUSY', f => { f.state.descendants = [{ kind: 'diagnostic' }]; }],
    ['UNKNOWN', f => { f.state.descendants = null; }],
  ]) {
    const f = await probeFixture(); change(f); await assert.rejects(f.probe(), code(reason)); assert.equal(f.state.specs.length, 0);
  }
});

test('probe rejects lookalikes, custom runners and rewritten specs without running any command', async () => {
  for (const change of [f => { f.shell = { ...f.shell, constructor: f.shell.constructor, execute() { f.state.specs.push('unsafe'); } }; },
    f => { f.shell.execute = () => { f.state.specs.push('unsafe'); }; }, f => { f.shell.ctx.sandbox = { describe: () => f.state.description }; },
    f => { f.shell.ctx.subprocess = {}; }, f => { f.shell.program.dialect = 'bash'; }, f => { f.shell.program.executable = 'pwsh'; },
    f => { f.shell.program.executable = root + '\\pwsh.exe'; }, f => { f.shell.program.executable = 'D:\\evil\\powershell.exe'; },
    f => { f.state.argv = ['pwsh.exe', '-Command', 'unsafe']; },
    f => { f.state.description = undefined; }, f => { f.state.description.runner = 'other'; }, f => { f.state.description.enforcement = 'full'; },
    f => { f.shell.sandboxMode = undefined; }, f => { f.shell.sandboxMode = 'danger-full-access'; },
    ...[{ command: 'untrusted' }, { workdir: 'C:\\other' }, { sandboxPolicy: { mode: 'danger-full-access' } }, { onExpiry: 'none' },
      { timeoutMs: 0 }, { env: {} }, { stdin: '' }, { signal: undefined }].map(spec => f => { f.state.specOverride = spec; })]) {
    const f = await probeFixture(); change(f); assert.deepEqual(await f.probe(), failed); assert.equal(f.state.specs.length, 0);
  }
  const f = await probeFixture({ loadProviders: undefined }); // no installation anchor, no module resolution
  assert.deepEqual(await f.probe(), failed); assert.equal(f.state.specs.length, 0);
});

test('probe rejects redirected executable paths and changes during final verification, pins native argv during asynchronous preparation', async () => {
  const redirected = await probeFixture({ inspectPath: path => ({ real: path, stat: { isSymbolicLink: () => true } }) });
  assert.deepEqual(await redirected.probe(), failed); assert.equal(redirected.state.specs.length, 0);
  for (const change of [f => { f.shell.program.executable = root + '\\pwsh.exe'; }, f => { f.shell.ctx.sandbox = {}; },
    f => { f.shell.ctx.subprocess = {}; }, f => { f.shell = { ...f.shell }; }, f => { f.shell.ctx.sandbox.runnerCommand = ['unsafe']; }]) {
    const f = await probeFixture(); let count = 0;
    f.ctx.subagents.listDescendants = async () => { if (++count === 2) change(f); return []; };
    assert.deepEqual(await f.probe(), unknown); assert.equal(f.state.specs.length, 0);
  }
  const f = await probeFixture(); const executable = f.shell.program.executable;
  f.state.lateChange = () => { f.shell.program.executable = root + '\\pwsh.exe'; };
  assert.deepEqual(await f.probe(), unknown); assert.ok(f.state.finalArgv[0] === executable || f.state.finalArgv[0].includes('project'));
});

const localAppData = 'C:\\Users\\fixture\\AppData\\Local';
const storeTarget = 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe\\pwsh.exe';
for (const alias of ['pwsh.exe', 'Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe']) {
  const executable = localAppData + '\\Microsoft\\WindowsApps\\' + alias;
  async function storeProbe(evidence, installed = true) {
    const inspectPath = path => path === executable
      ? { stat: { isSymbolicLink: () => true, isFile: () => false }, ...evidence }
      : { real: path, stat: { isSymbolicLink: () => false, isDirectory: () => true } };
    const f = await probeFixture({ localAppData, inspectPath, physicalStoreCheck: target => installed && target === storeTarget });
    f.shell.program.executable = executable;
    return f;
  }

  test('Store alias requires a verified PowerShell target: ' + alias, async () => {
    for (const evidence of [{ real: storeTarget }, { realpathDenied: true, link: storeTarget }]) {
      const f = await storeProbe(evidence);
      assert.deepEqual(await f.probe(), { status: 'healthy' });
      assert.equal(f.state.specs.length, 1);
    }
  });

  test('Store alias rejects regular files, unrelated targets and missing installs before execution: ' + alias, async () => {
    for (const evidence of [
      { real: executable, stat: { isSymbolicLink: () => false, isFile: () => true } },
      { real: 'C:\\other\\pwsh.exe' },
      { realpathDenied: true, link: storeTarget },
      { realpathDenied: true },
    ]) {
      const f = await storeProbe(evidence, false);
      assert.deepEqual(await f.probe(), failed);
      assert.equal(f.state.specs.length, 0);
    }
  });
}

test('remote workingDirectory host leaves the local binding unknown before any execution', async () => {
  const f = await probeFixture(); f.ctx.workingDirectory = { host: () => ({ cwd: root + '\\remote' }) };
  await assert.rejects(f.probe(), code('UNKNOWN')); assert.equal(f.state.specs.length, 0);
});

test('unknown execution skips postcheck; any post-execution state change is unknown, not a normal refusal', async () => {
  for (const uncertain of [true, false]) {
    const f = await probeFixture(); let count = 0;
    f.ctx.subagents.listDescendants = async () => { count++; return []; };
    f.state.result = r => { f.agent.inbox.nextTurn.push({}); return uncertain ? null : r; };
    assert.deepEqual(await f.probe(), unknown); assert.equal(count, 2);
  }
  const f = await probeFixture(); f.state.result = r => { f.ctx.agents.get = () => undefined; return r; };
  assert.deepEqual(await f.probe(), unknown);
});

test('probe only classifies the native same-directory Win32 5 workspace grant preparation error', async () => {
  function grant(path = root) {
    const detail = `SetNamedSecurityInfoW failed (Win32 5): grantWrite(${path})`;
    return { code: 'SANDBOX_PREPARATION_FAILED', name: 'SandboxPreparationError', cause: { code: 'WIN32_ERROR', api: 'SetNamedSecurityInfoW', win32Code: 5, message: detail },
      message: `sandbox-local: windows-acl workspace grant failed: Win32Error: ${detail}. The command did not run; PRIVATE` };
  }
  for (const [error, expected] of [[grant(), blocked], [grant(root + '-other'), failed], [grant(root + '\\child'), failed],
    [{ ...grant(), cause: undefined }, failed], [{ ...grant(), cause: { ...grant().cause, win32Code: 50 } }, failed],
    [{ ...grant(), message: 'PRIVATE ' + grant().message }, failed], [{ ...grant(), message: grant().message.replace('workspace grant', 'temp grant') }, failed],
    [{ ...grant(), code: 'ECONNRESET' }, unknown], [new Error('PRIVATE'), unknown]]) {
    const f = await probeFixture(); f.state.spawnFailure = error; assert.deepEqual(await f.probe(), expected);
  }
  const f = await probeFixture(); f.state.result = () => { throw grant(); }; assert.deepEqual(await f.probe(), unknown);
});

test('probe rejects incomplete, inconsistent or unconfined result evidence and never echoes raw output', async () => {
  const changes = [{ sandbox: undefined }, { signal: 'SIGKILL' }, { exitCode: null }, { timedOut: true }, { aborted: true }, { timeoutMs: 5 },
    { stdout: { text: 'PRIVATE', truncated: false } }, { stderr: { text: 'PRIVATE', truncated: false } }];
  for (const patch of changes) {
    const f = await probeFixture(); f.state.result = r => ({ ...r, ...patch }); assert.deepEqual(await f.probe(), unknown);
  }
  for (const patch of [{ mode: 'read-only' }, { mode: 'danger-full-access' }, { enforcement: undefined }, { enforcement: 'full' }, { denied: undefined }, { runnerFailed: true }]) {
    const f = await probeFixture(); f.state.result = r => ({ ...r, sandbox: { ...r.sandbox, ...patch } }); assert.deepEqual(await f.probe(), unknown);
  }
  for (const mutate of [r => { r.stdout.truncated = true; }, r => { r.stdout.text += 'PRIVATE'; }, r => { r.stderr.spillPath = 'PRIVATE'; }]) {
    const f = await probeFixture(); f.state.result = r => { mutate(r); return r; }; assert.deepEqual(await f.probe(), unknown);
  }
  const f = await probeFixture(); f.state.result = r => ({ ...r, exitCode: 1 }); assert.deepEqual(await f.probe(), failed);
  f.state.result = r => ({ ...r, sandbox: { ...r.sandbox, denied: true } }); assert.deepEqual(await f.probe(), failed);
});

test('deadline and control disconnect terminate pending execution and never report success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const close of [false, true]) {
    const f = await probeFixture(); const started = Promise.withResolvers();
    f.state.result = () => { started.resolve(); return new Promise(() => {}); };
    const pending = f.probe(); await started.promise;
    if (close) { f.control.dispose(); await assert.rejects(pending, code('UNKNOWN')); }
    else { t.mock.timers.tick(10000); assert.deepEqual(await pending, unknown); }
    assert.equal(f.state.kills, 1); assert.equal(f.state.specs[0].signal.aborted, true);
  }
});

test('private client only accepts exact probe params and closed response tuples; disconnect stays unknown', async () => {
  const params = { sessionId: 'session-1', cwd: root };
  for (const result of [{ status: 'healthy' }, unknown, failed, blocked, { status: 'healthy', output: 'PRIVATE' }, { status: 'unknown', code: blocked.code }, null]) {
    let sent;
    const stream = new Duplex({ read() {}, write(data, _encoding, done) { sent = JSON.parse(data); done(); } });
    const client = createControlClient(stream);
    await assert.rejects(client.request('probe', { ...params, command: 'unsafe' }), { code: 'DSH_ACP_INVALID_INPUT' }); assert.equal(sent, undefined);
    const request = client.request('probe', params); assert.deepEqual(sent, { jsonrpc: '2.0', id: 1, method: 'probe', params });
    if (result === null) stream.push(null); else stream.push(JSON.stringify({ jsonrpc: '2.0', id: 1, result }) + '\n');
    if (result === null || result.output || (result.status === 'unknown' && result.code === blocked.code)) await assert.rejects(request, code('UNKNOWN'));
    else assert.deepEqual(await request, result);
    client.dispose();
  }
});

test('Codex guard is per agent, survives rebind, and blocks delegation aliases, dynamic tools and escalation', async () => {
  const f = fixture(); const guards = [], masks = [];
  const tools = { guard: fn => guards.push(fn), restrict: mask => masks.push(mask) };
  f.agent.ctx = { tools };
  assert.equal((await f.control.dispatch('bind', f.params)).toolGuard, undefined);
  assert.deepEqual(guards, []); assert.deepEqual(masks, []);
  const control = createNativeControl({ ...f.options, toolGuard: 'codex' });
  for (const method of ['bind', 'bind', 'get']) assert.equal((await control.dispatch(method, f.params)).toolGuard, 'codex');
  assert.equal(guards.length, 1); assert.equal(masks.length, 1);
  const invoke = (name, extra) => guards[0]({ name, agent: f.agent, ...extra });
  for (const name of ['external_session', 'external_subagent_send', 'list_external_agent_models',
    'subagent_codex', 'subagent_antigravity', 'subagent', 'subagent_fork', 'send_message', 'workflow', 'schedule_create']) {
    assert.ok(masks[0].deny.includes(name)); assert.match(invoke(name), /cannot delegate/);
  }
  for (const name of ['mcp__codex__codex', 'future_agent', 'external_session_new', 'run_code', 'cua_run_code']) assert.ok(invoke(name));
  for (const name of ['read', 'edit', 'pwsh', 'grep', 'apply_patch']) assert.equal(invoke(name), undefined);
  const write = mode => invoke('write', { arguments: { file_path:'proof.txt', content:'ok', sandbox_permissions:mode, justification:'test' } });
  assert.equal(write('workspace-write'), undefined);
  for (const invalid of ['danger-full-access', 'unknown', null, '']) assert.ok(write(invalid));
  await control.dispatch('configure', { ...f.params, permissionMode:'read-only' });
  assert.ok(write('workspace-write'));
  assert.ok(invoke('pwsh', { arguments: { sandbox_permissions: 'danger-full-access' } }));
  assert.ok(invoke('read', { definition: { origin: { name: 'external_session' } } }));
  assert.ok(invoke('read', { agent: { ...f.agent } }));
  const resumed = { ...f.agent }; f.ctx.agents.get = () => resumed;
  await control.dispatch('bind', f.params);
  assert.equal(guards.length, 2); assert.ok(invoke('read'));
  assert.equal(guards[1]({ agent: resumed, name: 'read' }), undefined);
  control.dispose(); assert.ok(guards[1]({ agent: resumed, name: 'read' }));
});

test('Codex guard fails closed on unsupported hosts, unsafe presets and unknown guard names', async () => {
  const f = fixture(); const options = { ...f.options, toolGuard: 'codex' };
  for (const change of [{ toolGuard: 'unknown' }, { permissionModes: ['workspace-write'] }, { permissionModes: ['danger-full-access'] }]) {
    assert.throws(() => createNativeControl({ ...options, ...change }), code('DENIED'));
  }
  assert.ok(createNativeControl({ ...options, permissionModes: ['read-only', 'danger-full-access'] }));
  const control = createNativeControl(options);
  await assert.rejects(control.dispatch('bind', f.params), code('INVALID'));
  await assert.rejects(control.dispatch('get', f.params), code('MISMATCH'));
});

test('bind/get read actual policy; configure pins and flushes native state without model calls', async () => {
  const f = fixture(); const initial = await f.control.dispatch('bind', { ...f.params, cwd: '/alias' });
  assert.deepEqual(initial, { ...f.params, permissionMode: 'workspace-write', sandboxMode: 'workspace-write', approvalPolicy: 'ask' });
  const next = await f.control.dispatch('configure', { ...f.params, permissionMode: 'read-only' });
  assert.equal(next.sandboxMode, 'read-only'); assert.equal(f.state.writes, 1); assert.equal(f.state.flushes, 1);
  assert.deepEqual(await f.control.dispatch('get', f.params), next);
});

test('unbound, mismatched, replaced Agent and unknown fields fail closed', async () => {
  const f = fixture(); await assert.rejects(f.control.dispatch('get', f.params), code('MISMATCH'));
  await assert.rejects(f.control.dispatch('bind', { ...f.params, cwd: '/elsewhere' }), code('MISMATCH'));
  await f.control.dispatch('bind', f.params);
  await assert.rejects(f.control.dispatch('get', { ...f.params, extra: true }), code('INVALID'));
  f.ctx.agents.get = () => ({ ...f.agent });
  await assert.rejects(f.control.dispatch('get', f.params), code('MISMATCH'));
});

test('explicit rebind permits native close/resume identity replacement but never workspace rebasing', async () => {
  const f = fixture(); await f.control.dispatch('bind', f.params);
  const resumed = { ...f.agent, session: { ...f.session, header: { ...f.session.header } } };
  f.ctx.agents.get = () => resumed;
  await assert.rejects(f.control.dispatch('get', f.params), code('MISMATCH'));
  assert.equal((await f.control.dispatch('bind', f.params)).sessionId, f.params.sessionId);
  await assert.rejects(f.control.dispatch('bind', { ...f.params, cwd: '/new-root' }), code('MISMATCH'));
});

test('launch permissions cannot be widened, wrong profiles and altered native presets reject', async () => {
  const f = fixture(); await f.control.dispatch('bind', f.params);
  await assert.rejects(f.control.dispatch('configure', { ...f.params, permissionMode: 'danger-full-access' }), code('DENIED'));
  f.ctx.profileContext.name = 'desktop'; assert.throws(() => createNativeControl(f.options), code('DENIED'));
  f.ctx.profileContext.name = 'acp'; f.ctx.permissionPresets.resolve = () => ({ sandbox: 'danger-full-access', approval: 'never' });
  assert.throws(() => createNativeControl(f.options), code('DENIED'));
  assert.equal(f.state.writes, 0);
});

test('busy driver, maintenance, queued input, children, diagnostics and background jobs reject before write', async () => {
  for (const change of [f => { f.agent.status = 'running'; }, f => { f.state.lock = true; }, f => { f.agent.inbox.nextTurn.push({}); }, f => { f.agent.inbox.nextStep.push({}); }, f => { f.state.descendants = [{ kind: 'child', id: 'child', mode: 'continuable', activity: 'running' }]; }, f => { f.state.descendants = [{ kind: 'diagnostic', id: 'child' }]; }, f => { f.state.descendants = [{ kind: 'child', id: 'child', mode: 'external', activity: 'inactive' }]; }, f => { f.state.jobs = [{ status: 'running' }]; }, f => { f.state.jobs = [{ status: 'stopping' }]; }, f => { f.state.jobs = [{ status: 'failed' }]; }]) {
    const f = fixture(); await f.control.dispatch('bind', f.params); change(f);
    await assert.rejects(f.control.dispatch('configure', { ...f.params, permissionMode: 'read-only' }), code('BUSY'));
    assert.equal(f.state.writes, 0);
  }
});

test('post-mutation flush and readback failures return UNKNOWN, never a false rollback', async () => {
  for (const change of [f => { f.ctx.sessions.flush = async () => { throw new Error('disk'); }; }, f => { f.ctx.permissionPresets.current = () => 'workspace-write'; }]) {
    const f = fixture(); await f.control.dispatch('bind', f.params); change(f);
    await assert.rejects(f.control.dispatch('configure', { ...f.params, permissionMode: 'read-only' }), code('UNKNOWN'));
    assert.equal(f.state.mode, 'read-only'); assert.equal(f.state.writes, 1);
  }
});

test('idle history is allowed, permissions are actual state not caller echoes', async () => {
  const f = fixture(); f.session.history = ['existing']; f.state.preset = 'danger-full-access'; f.state.mode = 'danger-full-access'; f.state.approval = 'never';
  const before = await f.control.dispatch('bind', f.params); assert.equal(before.permissionMode, 'danger-full-access');
  const after = await f.control.dispatch('configure', { ...f.params, permissionMode: 'workspace-write' }); assert.equal(after.approvalPolicy, 'ask');
});

test('private carrier isolates slow probes by session and preserves order within one session', async t => {
  const [sender, receiver] = duplexPair();
  const client = createControlClient(sender);
  const started = [], gates = new Map(['a', 'b', 'c', 'd'].map(id => [id, Promise.withResolvers()]));
  const close = serveControl(receiver, {
    dispose() {},
    async dispatch(method, { sessionId }) {
      started.push([method, sessionId]);
      if (method === 'probe') await gates.get(sessionId).promise;
      return method === 'probe' ? { status: 'healthy' } : { sessionId };
    },
  });
  t.after(() => { for (const gate of gates.values()) gate.resolve(); client.dispose(); close(); });
  const probes = [...gates.keys()].map(sessionId => client.request('probe', { sessionId, cwd: root }));
  const queued = client.request('get', { sessionId: 'a', cwd: root });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [...gates.keys()].map(id => ['probe', id]));
  for (const id of ['d', 'c', 'b']) gates.get(id).resolve();
  await Promise.all(probes.slice(1));
  assert.equal(started.length, 4);
  gates.get('a').resolve();
  assert.deepEqual(await probes[0], { status: 'healthy' });
  assert.deepEqual(await queued, { sessionId: 'a' });
  assert.deepEqual(started.at(-1), ['get', 'a']);
  assert.equal(client.diagnostics().pending, 0);
});

test('private carrier uses JSONRPC ids, contains native errors, and rejects oversized frames', async () => {
  let output = ''; const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
  const f = fixture(); const close = serveControl(stream, f.control);
  stream.push(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bind', params: f.params }) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(output).result.sessionId, f.params.sessionId); output = '';
  stream.push(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'configure', params: { ...f.params, permissionMode: 'danger-full-access' } }) + '\n');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(JSON.parse(output).error.code, 'DSH_ACP_CONTROL_DENIED');
  stream.push('x'.repeat(16385)); assert.equal(stream.destroyed, true); close();
});
