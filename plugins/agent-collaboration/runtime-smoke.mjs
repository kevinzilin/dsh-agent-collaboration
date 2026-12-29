/** Isolated installed-runtime smoke. Run with ELECTRON_RUN_AS_NODE=1 and
 * DSH_NODE_EXECUTABLE; PATH Node cannot read the installed ASAR modules.
 * No user sessions, secrets, profile writes, pairing grants or model calls.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve, sep, isAbsolute } from 'node:path';
import { createServer } from 'node:net';
import * as plugin from '@local/agent-collaboration/bridge';
import * as monitor from '@local/agent-collaboration';
import * as routing from '@local/agent-collaboration/routing';
import * as persistent from '@local/agent-collaboration/persistent';

assert.ok(process.versions.electron, 'Use installed Electron with ELECTRON_RUN_AS_NODE=1');
assert.ok(isAbsolute(process.env.DSH_INSTALL_DIR ?? ''), 'DSH_INSTALL_DIR must name the installed package');
const runtimeDir = process.env.DSH_INSTALL_DIR;
const requireInstalled = createRequire(join(runtimeDir, 'package.json'));
const { Context } = requireInstalled('@deepseek-ai/cordis');
const { HostConnectionService, ConnectionAuthentication } = requireInstalled('@deepseek-ai/dsh-client-connection');
const rootPath = await mkdtemp(join(tmpdir(), 'dsh-v2-runtime-smoke-'));
assert.ok(resolve(rootPath).startsWith(resolve(tmpdir()) + sep), 'Temp root must be under tempdir');
const jobsRoot = join(rootPath, 'jobs'), creationsRoot = join(rootPath, 'creations'), pairRoot = join(rootPath, 'pairs');
const report = { runtime: process.versions.electron, activation: false, policyWriters: 'not-tested', exactRoutes: 0, noGrantListenerStatus: null, locksReleased: false, listenerReleased: false, routesDisposed: false, tempRemoved: false, policyRemoved: false, modelCalls: 0, sessionCreates: 0 };
const modules = [];
let bridge, deps, carrier, service, reservation;
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
const bind = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
try {
  reservation = createServer(); await bind(reservation); const port = reservation.address().port; await close(reservation); reservation = undefined;
  const root = new Context();
  const tools = [], providers = [];
  const mockServices = {
    profileContext: { name: 'desktop', installAnchor: join(runtimeDir, 'package.json') },
    workingDirectory: {}, subprocess: { spawn: () => assert.fail('no workers on activation') },
    subagents: { registerProvider: p => providers.push(p.name) },
    credentials: {}, webServer: { host: '127.0.0.1', protocol: 'http:' },
    sessions: { get: id => id === 'smoke-fixture' ? { id } : undefined }, agents: { get: () => undefined, list: () => [] },
    agentPresets: { presetForSession() {}, inspectCompositions: async () => [], list: async () => [] },
    workspaceRegistry: { get() {}, list: () => [] },
    sessionController: { create() { report.sessionCreates++; throw new Error('Fixture must not create sessions'); } }, modelController: { catalog: async () => ({ groups: [] }) },
    sandboxPolicy: { resolve() {} }, approval: {}, tools: { register: tool => tools.push(tool.name), definitions: () => [], guard() {} }, shell: { sandboxMode: 'workspace-write' },
    sessionProjections: { async register(unit) { assert.equal(unit.stateSchema.parse(unit.init()), false); return { stateOf: () => false }; } },
    llm: { resolveCallConfig() { report.modelCalls++; throw new Error('Fixture must not resolve a model call'); } },
    remoteAccess: { registerPolicy: () => () => { report.policyRemoved = true; }, invalidate() {} },
    typertGateway: { invoke() { report.modelCalls++; throw new Error('Fixture must not invoke Gateway'); }, stream() { report.modelCalls++; throw new Error('Fixture must not follow'); } },
  };
  deps = await root.plugin({ name: 'runtime-smoke-business-fixtures', apply(ctx) {
    for (const [name, value] of Object.entries(mockServices)) ctx.provide(name, value);
    // Newer carriers inject the registry. Leave it empty: no caller is authenticated.
    if (ConnectionAuthentication) new ConnectionAuthentication(ctx);
  } });
  carrier = await root.plugin({ name: 'runtime-smoke-real-carrier', inject: ConnectionAuthentication ? ['connection.authentication'] : ['credentials'], apply(ctx) {
    service = ConnectionAuthentication ? new HostConnectionService(ctx, [])
      : new HostConnectionService(ctx, [], { isAuthenticated: () => false, authenticateApi: () => undefined });
  } });
  // Preserve the real plugin's exact inject realm. Only pairRoot is overridden;
  // policyWriters is intentionally omitted, exercising its actual ASAR loader.
  // A Desktop Host lacks the tool-process DSH_INSTALL_DIR environment. Verify
  // the explicit owner configuration works with that variable really absent.
  delete process.env.DSH_INSTALL_DIR;
  try {
    assert.equal(process.env.DSH_INSTALL_DIR, undefined);
    modules.push(await root.plugin(monitor, { root: join(rootPath, 'monitor') }));
    modules.push(await root.plugin(routing, { antigravity: process.execPath }));
    modules.push(await root.plugin(persistent, {}));
    for (const fiber of modules) assert.equal(fiber.state, 2);
    assert.deepEqual(tools.sort(), ['collab_access', 'collab_check_workspace', 'collab_inspect', 'external_session',
      'external_subagent_send', 'list_external_agent_models', 'subagent_antigravity', 'subagent_codex']);
    assert.equal(new Set(providers).size, 3);
    report.tools = tools.length; report.providers = providers.length;
    bridge = await root.plugin({ name: plugin.name, inject: plugin.inject, apply: (ctx, config) => plugin.apply(ctx, config, { pairRoot }) }, { jobsRoot, creationsRoot, port });
    report.ownerRuntimeConfigWithoutEnv = true;
  } finally { process.env.DSH_INSTALL_DIR = runtimeDir; }
  assert.equal(bridge.state, 2, 'Cordis plugin must enter ACTIVE');
  report.activation = true; report.policyWriters = 'installed-dynamic-load';
  const shared = service.createSharedFetchHandler('/api');
  const monitorRequest = endpoint => new Request('http://dsh.internal/api/collaboration-monitor/' + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const monitorEndpoints = ['list', 'conversation', 'events', 'text', 'result'];
  for (const endpoint of monitorEndpoints) {
    assert.equal((await shared.fetch(monitorRequest(endpoint), service.browserPeer)).status, 400, endpoint);
  }
  report.monitorRoutes = monitorEndpoints.length;
  const endpoints = ['status', 'issue', 'revoke', 'creation-options', 'creation-status', 'creation-issue', 'creation-revoke'];
  const request = endpoint => new Request(`http://dsh.internal/api/desktop-collaboration-owner/${endpoint}`, { method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' }, body: '{}' });
  for (const endpoint of endpoints) {
    // Actual existing browserPeer passes the exact-route owner gate, then lack
    // of any credentials fails re-admit. 401 proves routing without authorizing.
    const response = await shared.fetch(request(endpoint), service.browserPeer);
    assert.equal(response.status, 401, endpoint); report.exactRoutes++;
  }
  if (ConnectionAuthentication) {
    // Only in this isolated Context: accept one synthetic read, then remove the verifier.
    const probe = await root.plugin({ name: 'runtime-smoke-owner', inject: ['connection.authentication'], apply(ctx) {
      ctx['connection.authentication'].register({ authenticate: req => req.headers.get('x-smoke') === 'status' ? service.browserPeer : undefined });
    } });
    try {
      const req = request('status');
      const body = JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: 'desktop-collaboration-owner/status', payload: { sessionId: 'smoke-fixture' } });
      req.headers.set('x-smoke', 'status');
      const res = await shared.fetch(new Request(req.url, { method: 'POST', headers: req.headers, body }), service.browserPeer);
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).result, { ok: true, value: { sessionId: 'smoke-fixture', pairings: [], jobs: [], detail: null } });
      report.ownerStatusRead = true;
    } finally { await probe.dispose(); }
  }
  const missing = await shared.fetch(request('not-a-route'), service.browserPeer); assert.equal(missing.status, 404);
  const listener = await fetch(`http://127.0.0.1:${port}/collaboration/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
  report.noGrantListenerStatus = listener.status; assert.equal(listener.status, 401); await listener.arrayBuffer();
  for (const path of [join(jobsRoot, 'jobs.lock'), join(creationsRoot, 'creations.lock')]) {
    const lock = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(lock.host, hostname()); assert.equal(lock.pid, process.pid); assert.match(lock.token, /^[a-f0-9-]{36}$/);
  }
  report.recoverableOwnerLocks = true;
  await bridge.dispose(); bridge = undefined;
  for (const folder of [jobsRoot, creationsRoot]) assert.equal((await readdir(folder)).some(name => name.endsWith('.lock')), false);
  report.locksReleased = true;
  for (const endpoint of endpoints) assert.equal((await shared.fetch(request(endpoint), service.browserPeer)).status, 404);
  for (const fiber of modules.splice(0)) await fiber.dispose();
  for (const endpoint of monitorEndpoints) assert.equal((await shared.fetch(monitorRequest(endpoint), service.browserPeer)).status, 404);
  report.routesDisposed = true;
  reservation = createServer();
  await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(port, '127.0.0.1', resolve); });
  report.listenerReleased = true; await close(reservation); reservation = undefined;
  assert.equal(report.policyRemoved, true); assert.equal(report.modelCalls, 0); assert.equal(report.sessionCreates, 0);
} finally {
  if (reservation) await close(reservation);
  for (const fiber of modules) await fiber.dispose();
  await bridge?.dispose(); await carrier?.dispose(); await deps?.dispose();
  // rootPath was resolved and checked against tempdir before creating contents.
  await rm(rootPath, { recursive: true, force: true }); report.tempRemoved = true;
}
console.log(JSON.stringify(report, null, 2));
