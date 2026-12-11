// Opt-in isolated installed-runtime check. NEVER sends session/prompt or reads real credentials.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpClient } from '../../integrations/dsh-acp/client.mjs';

const [executable, installDir] = process.argv.slice(2);
if (!isAbsolute(executable ?? '') || !isAbsolute(installDir ?? '')) throw new Error('Explicit installed executable and CLI directory required.');
const root = await mkdtemp(join(tmpdir(), 'dsh-native-permission-smoke-'));
const workspace = join(root, 'workspace'); await mkdir(workspace);
const startedAt = Date.now();
const evidence = { schemaVersion: 1, zeroModelPrompts: true, isolatedHomes: true, steps: [], completed: false };
const launch = { executable, args: [join(installDir, 'lib', 'bin.js'), '--profile', 'acp', '--patch', join(dirname(fileURLToPath(import.meta.url)), 'cordis.patch.yml')], cwd: workspace, control: { permissionModes: ['read-only', 'workspace-write'] }, env: { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents'), HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), DSH_TELEMETRY_DISABLED: '1' } };
let client;
const watchdog = setTimeout(() => { evidence.watchdogExpired = true; void client?.dispose().catch(() => {}); }, 150000);
try {
  client = createAcpClient(launch, { timeoutMs: 45000 }); await client.initialize(); evidence.steps.push('initialize');
  const session = await client.request('session/new', { cwd: workspace, mcpServers: [] }); evidence.steps.push('new');
  const params = { sessionId: session.sessionId, cwd: workspace };
  const bound = await client.control('bind', params); assert.equal(bound.sessionId, session.sessionId); evidence.steps.push('bind');
  evidence.initial = { permissionMode: bound.permissionMode, sandboxMode: bound.sandboxMode, approvalPolicy: bound.approvalPolicy };
  for (const permissionMode of ['read-only', 'workspace-write', 'read-only']) {
    const changed = await client.control('configure', { ...params, permissionMode });
    assert.equal(changed.sessionId, session.sessionId); assert.equal(changed.permissionMode, permissionMode); assert.equal(changed.sandboxMode, permissionMode); assert.equal(changed.approvalPolicy, 'ask');
    const readback = await client.control('get', params); assert.deepEqual(readback, changed);
    evidence.steps.push(`configure/get:${permissionMode}`);
  }
  await assert.rejects(client.control('configure', { ...params, permissionMode: 'danger-full-access' }), { code: 'DSH_ACP_CONTROL_DENIED' }); evidence.steps.push('deny-ungranted-full-access');
  await client.request('session/close', { sessionId: session.sessionId }); evidence.steps.push('close');
  await client.dispose(); client = createAcpClient(launch, { timeoutMs: 45000 }); await client.initialize();
  await client.request('session/resume', { ...params, mcpServers: [] }); evidence.steps.push('restart/resume');
  const restored = await client.control('bind', params); assert.equal(restored.sessionId, session.sessionId); assert.equal(restored.permissionMode, 'read-only'); assert.equal(restored.sandboxMode, 'read-only'); assert.equal(restored.approvalPolicy, 'ask'); evidence.steps.push('bind/restored-policy');
  await client.control('configure', { ...params, permissionMode: 'workspace-write' }); evidence.steps.push('configure-existing-history');
  await client.request('session/close', { sessionId: session.sessionId }); evidence.steps.push('close');
  evidence.sameNativeSession = true; evidence.completed = true;
} catch (error) { evidence.error = { code: error.code ?? 'SMOKE_FAILED', ...(error.rpcCode === undefined ? {} : { rpcCode: error.rpcCode }) }; }
finally { evidence.diagnostics = client?.diagnostics(); try { await client?.dispose(); } catch (error) { evidence.cleanupError = error.code ?? 'UNKNOWN'; evidence.completed = false; } clearTimeout(watchdog); }
evidence.elapsedMs = Date.now() - startedAt;
await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ...evidence, evidencePath: join(root, 'evidence.json') }, null, 2));
if (!evidence.completed) process.exitCode = 1;
