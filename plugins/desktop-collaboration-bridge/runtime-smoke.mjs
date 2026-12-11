/** Isolated installed-runtime smoke. Run with ELECTRON_RUN_AS_NODE=1 and
 * DSH_NODE_EXECUTABLE; PATH Node cannot read the installed ASAR modules.
 * No user sessions, secrets, profile writes, pairing grants or model calls.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep, isAbsolute } from 'node:path';
import { createServer } from 'node:net';
import * as plugin from './index.js';

assert.ok(process.versions.electron, 'Use installed Electron with ELECTRON_RUN_AS_NODE=1');
assert.ok(isAbsolute(process.env.DSH_INSTALL_DIR ?? ''), 'DSH_INSTALL_DIR must name the installed package');
const runtimeDir = process.env.DSH_INSTALL_DIR;
const requireInstalled = createRequire(join(runtimeDir, 'package.json'));
const { Context } = requireInstalled('@deepseek-ai/cordis');
const { HostConnectionService } = requireInstalled('@deepseek-ai/dsh-client-connection');
const rootPath = await mkdtemp(join(tmpdir(), 'dsh-v2-runtime-smoke-'));
assert.ok(resolve(rootPath).startsWith(resolve(tmpdir()) + sep), 'Temp root must be under tempdir');
const jobsRoot = join(rootPath, 'jobs'), creationsRoot = join(rootPath, 'creations'), pairRoot = join(rootPath, 'pairs');
const report = { runtime: process.versions.electron, activation: false, policyWriters: 'not-tested', exactRoutes: 0, noGrantListenerStatus: null, locksReleased: false, listenerReleased: false, routesDisposed: false, tempRemoved: false, policyRemoved: false, modelCalls: 0, sessionCreates: 0 };
let bridge, deps, carrier, service, reservation;
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
const bind = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
try {
  reservation = createServer(); await bind(reservation); const port = reservation.address().port; await close(reservation); reservation = undefined;
  const root = new Context();
  const mockServices = {
    credentials: {}, webServer: { host: '127.0.0.1', protocol: 'http:' },
    sessions: { get: () => undefined }, agents: { get: () => undefined, list: () => [] },
    agentPresets: { presetForSession() {}, inspectCompositions: async () => [], list: async () => [] },
    workspaceRegistry: { get() {}, list: () => [] },
    sessionController: { create() { report.sessionCreates++; throw new Error('Fixture must not create sessions'); }, modelCatalog: async () => ({ groups: [] }) },
    sandboxPolicy: { resolve() {} }, approval: {}, tools: { definitions: () => [] }, shell: { sandboxMode: 'workspace-write' },
    llm: { resolveCallConfig() { report.modelCalls++; throw new Error('Fixture must not resolve a model call'); } },
    remoteAccess: { registerPolicy: () => () => { report.policyRemoved = true; }, invalidate() {} },
    typertGateway: { invoke() { report.modelCalls++; throw new Error('Fixture must not invoke Gateway'); }, stream() { report.modelCalls++; throw new Error('Fixture must not follow'); } },
  };
  deps = await root.plugin({ name: 'runtime-smoke-business-fixtures', apply(ctx) { for (const [name, value] of Object.entries(mockServices)) ctx.provide(name, value); } });
  carrier = await root.plugin({ name: 'runtime-smoke-real-carrier', inject: ['credentials'], apply(ctx) { service = new HostConnectionService(ctx, [], { isAuthenticated: () => false, authenticateApi: () => undefined }); } });
  // Preserve the real plugin's exact inject realm. Only pairRoot is overridden;
  // policyWriters is intentionally omitted, exercising its actual ASAR loader.
  // A Desktop Host lacks the tool-process DSH_INSTALL_DIR environment. Verify
  // the explicit owner configuration works with that variable really absent.
  delete process.env.DSH_INSTALL_DIR;
  try {
    assert.equal(process.env.DSH_INSTALL_DIR, undefined);
    bridge = await root.plugin({ name: plugin.name, inject: plugin.inject, apply: (ctx, config) => plugin.apply(ctx, config, { pairRoot }) }, { jobsRoot, creationsRoot, port, runtimeDir });
    report.ownerRuntimeConfigWithoutEnv = true;
  } finally { process.env.DSH_INSTALL_DIR = runtimeDir; }
  assert.equal(bridge.state, 2, 'Cordis plugin must enter ACTIVE');
  report.activation = true; report.policyWriters = 'installed-dynamic-load';
  const shared = service.createSharedFetchHandler('/api');
  const endpoints = ['status', 'issue', 'revoke', 'creation-options', 'creation-status', 'creation-issue', 'creation-revoke'];
  const request = endpoint => new Request(`http://dsh.internal/api/desktop-collaboration-owner/${endpoint}`, { method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' }, body: '{}' });
  for (const endpoint of endpoints) {
    // Actual existing browserPeer passes the exact-route owner gate, then lack
    // of any credentials fails re-admit. 401 proves routing without authorizing.
    const response = await shared.fetch(request(endpoint), service.browserPeer);
    assert.equal(response.status, 401, endpoint); report.exactRoutes++;
  }
  const missing = await shared.fetch(request('not-a-route'), service.browserPeer); assert.equal(missing.status, 404);
  const listener = await fetch(`http://127.0.0.1:${port}/collaboration/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
  report.noGrantListenerStatus = listener.status; assert.equal(listener.status, 401); await listener.arrayBuffer();
  assert.ok((await readdir(jobsRoot)).includes('jobs.lock'));
  assert.ok((await readdir(creationsRoot)).some(name => name.endsWith('.lock')));
  await bridge.dispose(); bridge = undefined;
  for (const folder of [jobsRoot, creationsRoot]) assert.equal((await readdir(folder)).some(name => name.endsWith('.lock')), false);
  report.locksReleased = true;
  for (const endpoint of endpoints) assert.equal((await shared.fetch(request(endpoint), service.browserPeer)).status, 404);
  report.routesDisposed = true;
  reservation = createServer();
  await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(port, '127.0.0.1', resolve); });
  report.listenerReleased = true; await close(reservation); reservation = undefined;
  assert.equal(report.policyRemoved, true); assert.equal(report.modelCalls, 0); assert.equal(report.sessionCreates, 0);
} finally {
  if (reservation) await close(reservation);
  await bridge?.dispose(); await carrier?.dispose(); await deps?.dispose();
  // rootPath was resolved and checked against tempdir before creating contents.
  await rm(rootPath, { recursive: true, force: true }); report.tempRemoved = true;
}
console.log(JSON.stringify(report, null, 2));
