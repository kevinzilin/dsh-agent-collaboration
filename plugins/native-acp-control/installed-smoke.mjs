// Opt-in isolated installed-runtime check. NEVER sends session/prompt or reads real credentials.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpClient } from '../../integrations/dsh-acp/client.mjs';

const [executable, installDir, ...flags] = process.argv.slice(2);
if (flags.some(flag => !['--codex', '--probe'].includes(flag)) || new Set(flags).size !== flags.length) throw new Error('Expected only --codex and/or --probe.');
const probe = flags.includes('--probe');
if (probe && process.platform !== 'win32') throw new Error('--probe requires Windows.');
if (!isAbsolute(executable ?? '') || !isAbsolute(installDir ?? '')) throw new Error('Explicit installed executable and CLI directory required.');
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-native-permission-smoke-')));
const workspace = join(root, 'workspace'); await mkdir(workspace);
const startedAt = Date.now();
const evidence = { schemaVersion: 1, zeroModelPrompts: true, isolatedHomes: true, steps: [], completed: false };
const launch = { executable, args: [join(installDir, 'lib', 'bin.js'), '--profile', 'acp', '--patch', join(dirname(fileURLToPath(import.meta.url)), 'cordis.patch.yml')], cwd: workspace, control: { permissionModes: ['read-only', 'workspace-write'] }, env: { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents'), HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: process.env.LOCALAPPDATA ?? join(root, 'localappdata'), DSH_TELEMETRY_DISABLED: '1' } };
const guarded = flags.includes('--codex');
if (probe) {
  const temp = join(root, 'runtime-temp'); await mkdir(temp);
  launch.env.TEMP = launch.env.TMP = temp;
  evidence.separateRuntimeTemp = true;
}
if (guarded) {
  launch.control.toolGuard = 'codex';
  launch.env.DSH_PERMISSION_MODE = 'read-only';
}
let client;
const watchdog = setTimeout(() => { evidence.watchdogExpired = true; void client?.dispose().catch(() => {}); }, 150000);
try {
  evidence.stage = 'initialize';
  client = createAcpClient(launch, { timeoutMs: 45000 }); await client.initialize(); evidence.steps.push('initialize');
  evidence.stage = 'new';
  const session = await client.request('session/new', { cwd: workspace, mcpServers: [] }); evidence.steps.push('new');
  evidence.stage = 'bind';
  const params = { sessionId: session.sessionId, cwd: workspace };
  const bound = await client.control('bind', params); assert.equal(bound.sessionId, session.sessionId); evidence.steps.push('bind');
  if (guarded) { assert.equal(bound.toolGuard, 'codex'); evidence.steps.push('codex-guard'); }
  evidence.initial = { permissionMode: bound.permissionMode, sandboxMode: bound.sandboxMode, approvalPolicy: bound.approvalPolicy };
  for (const permissionMode of ['read-only', 'workspace-write', 'read-only']) {
    evidence.stage = `configure/get:${permissionMode}`;
    const changed = await client.control('configure', { ...params, permissionMode });
    assert.equal(changed.sessionId, session.sessionId); assert.equal(changed.permissionMode, permissionMode); assert.equal(changed.sandboxMode, permissionMode); assert.equal(changed.approvalPolicy, 'ask');
    const readback = await client.control('get', params); assert.deepEqual(readback, changed);
    evidence.steps.push(`configure/get:${permissionMode}`);
    if (probe && permissionMode === 'workspace-write') {
      evidence.stage = 'probe';
      evidence.verifiedWorkspaceWriteAsk = true;
      evidence.sameWorkspace = readback.cwd === workspace;
      assert.equal(evidence.sameWorkspace, true);
      evidence.probe = await client.control('probe', params);
      evidence.stage = 'probe-result';
      assert.deepEqual(evidence.probe, { status: 'healthy' });
      evidence.stage = 'post-probe-readback';
      assert.deepEqual(await client.control('get', params), readback);
      evidence.steps.push('probe:healthy');
    }
  }
  evidence.stage = 'deny-ungranted-full-access';
  await assert.rejects(client.control('configure', { ...params, permissionMode: 'danger-full-access' }), { code: 'DSH_ACP_CONTROL_DENIED' }); evidence.steps.push('deny-ungranted-full-access');
  evidence.stage = 'close/restart/resume';
  await client.request('session/close', { sessionId: session.sessionId }); evidence.steps.push('close');
  await client.dispose(); client = createAcpClient(launch, { timeoutMs: 45000 }); await client.initialize();
  await client.request('session/resume', { ...params, mcpServers: [] }); evidence.steps.push('restart/resume');
  evidence.stage = 'bind/restored-policy';
  const restored = await client.control('bind', params); assert.equal(restored.sessionId, session.sessionId); assert.equal(restored.permissionMode, 'read-only'); assert.equal(restored.sandboxMode, 'read-only'); assert.equal(restored.approvalPolicy, 'ask'); evidence.steps.push('bind/restored-policy');
  if (guarded) { assert.equal(restored.toolGuard, 'codex'); evidence.steps.push('codex-guard/restored'); }
  evidence.stage = 'configure-existing-history/close';
  await client.control('configure', { ...params, permissionMode: 'workspace-write' }); evidence.steps.push('configure-existing-history');
  await client.request('session/close', { sessionId: session.sessionId }); evidence.steps.push('close');
  evidence.sameNativeSession = true; evidence.completed = true; evidence.stage = 'complete';
} catch (error) { evidence.error = { code: /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'SMOKE_FAILED', ...(Number.isSafeInteger(error.rpcCode) ? { rpcCode: error.rpcCode } : {}) }; }
finally { evidence.diagnostics = client?.diagnostics(); try { await client?.dispose(); } catch (error) { evidence.cleanupError = error.code ?? 'UNKNOWN'; evidence.completed = false; } clearTimeout(watchdog); }
evidence.elapsedMs = Date.now() - startedAt;
await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ...evidence, evidencePath: join(root, 'evidence.json') }, null, 2));
if (!evidence.completed) process.exitCode = 1;
