// Opt-in installed-runtime conformance. Never sends session/prompt.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { createAcpClient } from './client.mjs';
const [executable, installDir] = process.argv.slice(2);
if (!isAbsolute(executable ?? '') || !isAbsolute(installDir ?? '')) throw new Error('Explicit installed executable and CLI directory required');
const root = await mkdtemp(join(tmpdir(), 'dsh-acp-control-'));
const workspace = join(root, 'workspace'); await mkdir(workspace);
const launch = { executable, args: [join(installDir, 'lib', 'bin.js'), '--profile', 'acp'], cwd: workspace, env: { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents'), HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), DSH_TELEMETRY: '0' } };
const evidence = { schemaVersion: 1, root, zeroModelPrompts: true, methods: [], completed: false };
let client;
try {
  client = createAcpClient(launch, { timeoutMs: 60000 });
  await client.initialize(); evidence.methods.push('initialize');
  const session = await client.request('session/new', { cwd: workspace, mcpServers: [] }); evidence.methods.push('session/new');
  const model = session.configOptions?.find(x => x.id === 'model');
  if (!model || typeof model.currentValue !== 'string') throw new Error('Model config missing');
  evidence.selectedModel = model.currentValue;
  evidence.advertisedModels = model.options.flatMap(x => Array.isArray(x.options) ? x.options : [x]).map(x => ({ value: x.value, name: x.name })).slice(0, 200);
  const configured = await client.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: model.currentValue }); evidence.methods.push('session/set_config_option');
  if (configured.configOptions?.find(x => x.id === 'model')?.currentValue !== model.currentValue) throw new Error('Model selection mismatch');
  const effort = configured.configOptions.find(x => x.id === 'reasoning_effort');
  if (effort) {
    evidence.advertisedEfforts = effort.options.map(x => x.value).filter(x => typeof x === 'string');
    const value = effort.options.find(x => typeof x.value === 'string' && x.value && x.value !== 'off')?.value;
    if (!value) throw new Error('No non-off effort available');
    const selected = await client.request('session/set_config_option', { sessionId: session.sessionId, configId: 'reasoning_effort', value });
    if (selected.configOptions?.find(x => x.id === 'reasoning_effort')?.currentValue !== value) throw new Error('Effort selection mismatch');
    evidence.reasoningEffortConfigured = true;
  }
  await client.request('session/close', { sessionId: session.sessionId }); evidence.methods.push('session/close');
  const listed = await client.request('session/list', { cwd: workspace }); evidence.methods.push('session/list');
  // Installed index.ts:307 excludes ACTIVE sessions; list after close is authoritative.
  if (!listed.sessions?.some(x => x.sessionId === session.sessionId)) throw new Error('Closed persistent session was not listed');
  await client.dispose();
  client = createAcpClient(launch, { timeoutMs: 60000 }); await client.initialize();
  const resumed = await client.request('session/resume', { sessionId: session.sessionId, cwd: workspace, mcpServers: [] }); evidence.methods.push('session/resume');
  if (resumed.sessionId !== undefined && resumed.sessionId !== session.sessionId) throw new Error('Resume identity mismatch');
  if (resumed.configOptions?.find(x => x.id === 'model')?.currentValue !== model.currentValue) throw new Error('Resume model mismatch');
  await client.request('session/close', { sessionId: session.sessionId });
  evidence.completed = true;
} catch (error) { evidence.error = { code: error.code ?? 'SMOKE_FAILED', rpcCode: error.rpcCode }; }
finally { evidence.diagnostics = client?.diagnostics(); await client?.dispose(); }
await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
if (!evidence.completed) process.exitCode = 1;
