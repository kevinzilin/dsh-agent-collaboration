import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { mkdir, lstat, open, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
// Linked bundles live outside the Host loader's cache boundary. Keep all local
// Host imports on one generation, including transitive imports and re-exports.
import { isDesktopClient, ownerClient } from './protocol.mjs?bridge-cdx1';
import { createGrantRegistry } from './grants.mjs?bridge-cdx1';
import { createDesktopAdapter, registerCodexGuard } from './desktop-adapter.mjs?bridge-cdx1';
import { createDesktopJobs } from './jobs.mjs?bridge-cdx1';
import { createSessionProjection } from './session-projection.mjs?bridge-cdx1';
import { startBridgeListener } from './transport.mjs?bridge-cdx1';
import { createCreationGrants } from './creation-grants.mjs?bridge-cdx1';
import { createCreationStore } from './creation-store.mjs?bridge-cdx1';
import { createCreationAdapter, CREATED_SESSION_PREFIX } from './creation-adapter.mjs?bridge-cdx1';
import { createCreationRouter } from './creation-router.mjs?bridge-cdx1';
import { createOwnerCreationOperations, OWNER_CREATION_ENDPOINTS } from './owner-creation.mjs?bridge-cdx1';

export const name = 'desktop-collaboration-bridge';
export const inject = ['connection', 'remoteAccess', 'typertGateway', 'sessions', 'sessionProjections', 'agents', 'agentPresets', 'workspaceRegistry', 'sessionController', 'modelController', 'sandboxPolicy', 'approval', 'tools', 'llm', 'shell'];
export const OWNER_PREFIX = 'desktop-collaboration-owner';
const actions = ['send', 'status', 'events', 'result'];
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const fault = code => Object.assign(new Error(`Pairing operation unavailable (${code}).`), { code });
const exact = (input, keys) => { if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k))) throw fault('INVALID_INPUT'); };
const publicGrant = grant => ({ pairingId: grant.grantId, sessionId: grant.sessionId, clientId: grant.clientId, expiresAt: grant.expiresAt, actions: [...grant.actions] });

/** Host-only fixed-root writer. Bearers never enter responses, session records or logs. */
export function createPairFiles(root) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw fault('INVALID_ROOT');
  const owned = new Set();
  const file = id => { if (!uuid(id)) throw fault('INVALID_INPUT'); return join(root, `${id}.json`); };
  return {
    async save(grant, url) {
      if (!isDesktopClient(grant.clientId)) throw fault('INVALID_INPUT');
      await mkdir(root, { recursive: true, mode: 0o700 });
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink()) throw fault('PAIRING_STORE_UNSAFE');
      const path = file(grant.grantId);
      const handle = await open(path, 'wx', 0o600);
      owned.add(grant.grantId);
      try {
        await handle.writeFile(JSON.stringify({ ...(grant.schemaVersion === 2 ? { schemaVersion: 2, kind: grant.kind } : {}), grantId: grant.grantId, hostInstanceId: grant.hostInstanceId, clientId: grant.clientId, token: grant.token, expiresAt: grant.expiresAt, url }));
        await handle.sync();
      } finally { await handle.close(); }
    },
    async remove(id) { if (!owned.has(id)) return; try { await unlink(file(id)); } catch (e) { if (e.code !== 'ENOENT') throw fault('PAIRING_STORE_UNAVAILABLE'); } owned.delete(id); },
    async close() { await Promise.allSettled([...owned].map(id => this.remove(id))); },
  };
}

/** Receives the ACTUAL Peer returned by connection.admit(Request); never constructs one. */
export function createOwnerOperations({ sessions, grants, adapter, jobs, files, url }) {
  let chain = Promise.resolve(), closed = false;
  function validateSession(id) { if (!identity(id) || !sessions.get(id)) throw fault('SESSION_UNAVAILABLE'); }
  const run = async (endpoint, input, peer, signal) => {
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted || signal.aborted || closed) throw fault('OWNER_REQUIRED');
    if (endpoint === 'status') {
      exact(input, ['sessionId', 'pairingId', 'jobId', 'afterSeq']); validateSession(input.sessionId);
      const pairings = grants.list({ owner: true }).filter(g => g.sessionId === input.sessionId);
      const observed = [];
      for (const grant of pairings) { const page = await jobs.readSession({ currentGrant: grant, sessionId: input.sessionId }); observed.push(...page.jobs); }
      let detail = null;
      if (input.jobId !== undefined) {
        const grant = pairings.find(g => g.grantId === input.pairingId);
        if (!grant || !identity(input.jobId)) throw fault('GRANT_SCOPE_MISMATCH');
        const events = await jobs.invoke({ grant, action: 'events', args: { jobId: input.jobId, afterSeq: input.afterSeq ?? 0, limit: 50 } });
        const result = await jobs.invoke({ grant, action: 'result', args: { jobId: input.jobId } });
        detail = { events, result };
      }
      return { sessionId: input.sessionId, pairings: pairings.map(publicGrant), jobs: observed, detail };
    }
    if (endpoint === 'issue') {
      exact(input, ['sessionId', 'clientId', 'confirmed', 'expiresInMs']); validateSession(input.sessionId);
      const clientId = ownerClient(input);
      // A standalone v1 grant would bypass parent limits, retirement and child
      // ownership. Reserved IDs remain managed even after restart or expiry.
      if (input.sessionId.startsWith(CREATED_SESSION_PREFIX)) throw fault('MANAGED_SESSION');
      if (input.confirmed !== true || !Number.isSafeInteger(input.expiresInMs) || input.expiresInMs < 60000 || input.expiresInMs > 3600000) throw fault('CONFIRMATION_REQUIRED');
      if (grants.list({ owner: true }).length >= 20) throw fault('PAIRING_LIMIT');
      const grant = grants.issue({ owner: true }, { sessionId: input.sessionId, clientId, actions, expiresInMs: input.expiresInMs, confirmed: true });
      try {
        adapter.bind(peer, grant.grantId);
        await files.save(grant, url);
        // If owner disappears while saving, revoke instead of leaving ambiguous authority.
        if (peer.signal.aborted || signal.aborted || closed) throw fault('OWNER_REQUIRED');
        return publicGrant(grant);
      } catch (error) {
        // Revocation may reject an already-disposed owner: registry revoke is internal
        // cleanup of our just-issued capability, not a new authorization.
        grants.revoke({ owner: true }, grant.grantId);
        await Promise.allSettled([Promise.resolve().then(() => adapter.retireGrant(grant.grantId)), Promise.resolve().then(() => files.remove(grant.grantId))]);
        throw error;
      }
    }
    if (endpoint === 'revoke') {
      exact(input, ['sessionId', 'pairingId', 'clientId']); validateSession(input.sessionId);
      const clientId = ownerClient(input);
      if (!uuid(input.pairingId)) throw fault('INVALID_INPUT');
      const grant = grants.lookup(input.pairingId);
      // Never unlink a creation grant's file via the v1 endpoint.
      if (!grant || grant.sessionId !== input.sessionId || grant.clientId !== clientId) throw fault('GRANT_SCOPE_MISMATCH');
      const result = await adapter.revoke(peer, input.pairingId);
      await files.remove(input.pairingId);
      return result;
    }
    throw fault('NOT_FOUND');
  };
  return { invoke(endpoint, input, peer, signal) { const result = chain.then(() => run(endpoint, input, peer, signal)); chain = result.catch(() => {}); return result; }, async close() { closed = true; await chain; } };
}

/** Exact Fetch is owner-gated by Connection; re-admit original headers to obtain the real Peer.
 * Installed dsh-client-connection rpc-host.ts129-136 + http-bridge.ts54-87.
 * Missing credentials on a non-HTTP carrier fail closed: never synthesize ownerPeer.
 */
export function createOwnerRoute(endpoint, connection, operations) {
  if (!['status', 'issue', 'revoke', ...OWNER_CREATION_ENDPOINTS].includes(endpoint)) throw fault('NOT_FOUND');
  const method = `${OWNER_PREFIX}/${endpoint}`;
  return { path: `/api/${method}`, methods: ['POST'], requestBody: 'buffered', async fetch(request) {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    const admission = connection.admit(request);
    if ('rejection' in admission) return new Response('unauthorized', { status: admission.rejection, headers });
    const peer = admission.peer;
    if (peer.principal?.kind !== 'owner' || peer.signal.aborted) return new Response('forbidden', { status: 403, headers });
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405, headers });
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return new Response('JSON required', { status: 415, headers });
    if (Number(request.headers.get('content-length')) > 4096) return new Response('too large', { status: 413, headers });
    let bytes = 0; const chunks = [];
    const reader = request.body?.getReader();
    if (reader) try { for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 4096) { await reader.cancel(); return new Response('too large', { status: 413, headers }); } chunks.push(part.value); } } finally { reader.releaseLock(); }
    let envelope;
    try {
      envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')); exact(envelope, ['type', 'rpcId', 'method', 'payload']);
      if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 256 || envelope.method !== method || !Object.hasOwn(envelope, 'payload')) throw fault('INVALID_INPUT');
    } catch { return new Response('invalid envelope', { status: 400, headers }); }
    let result;
    try { result = { ok: true, value: await operations.invoke(endpoint, envelope.payload, peer, request.signal) }; }
    catch (error) {
      const code = ['OWNER_REQUIRED', 'INVALID_INPUT', 'SESSION_UNAVAILABLE', 'MANAGED_SESSION', 'CONFIRMATION_REQUIRED', 'PAIRING_LIMIT', 'GRANT_SCOPE_MISMATCH', 'PAIRING_STORE_UNSAFE', 'WORKSPACE_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'MODEL_NOT_ALLOWED', 'CREATION_UNAVAILABLE', 'CREATION_LIMIT'].includes(error?.code) ? error.code : 'PAIRING_UNAVAILABLE';
      result = { ok: false, error: { code: `desktop-pairing/${code.toLowerCase()}`, message: `Pairing operation unavailable (${code}).`, details: {} } };
    }
    return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result }, { headers });
  } };
}

async function loadPolicyWriters(runtimeDir = process.env.DSH_INSTALL_DIR) {
  if (typeof runtimeDir !== 'string' || !isAbsolute(runtimeDir)) throw fault('CREATION_UNAVAILABLE');
  const requireInstalled = createRequire(join(runtimeDir, 'package.json'));
  const [sandbox, approval, registry] = await Promise.all(['@deepseek-ai/dsh-sandbox-policy', '@deepseek-ai/dsh-user-approval', '@deepseek-ai/dsh-tool-registry-native'].map(name => import(pathToFileURL(requireInstalled.resolve(name)).href)));
  // A fresh native root per Agent scope; the Agent's ctx.tools.setRoot selects it.
  return { turnSchema: requireInstalled('zod').boolean(), setSandboxMode: sandbox.setSandboxMode, setApprovalPolicy: approval.setApprovalPolicy, createNativeRoot: () => new registry.NativeToolRegistry('desktop collaboration native root') };
}
export async function apply(ctx, config = {}, dependencies = {}) {
  exact(config, ['runtimeDir', 'jobsRoot', 'creationsRoot', 'port']);
  const root = config.jobsRoot ?? join(homedir(), '.acpx', 'dsh-desktop-jobs');
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) throw fault('INVALID_ROOT');
  const grants = createGrantRegistry();
  const creationGrants = createCreationGrants({ hostInstanceId: grants.hostInstanceId });
  const combinedGrants = {
    lookup: id => grants.lookup(id) ?? creationGrants.lookup(id),
    lookupChild: (id, parentId) => creationGrants.lookupChild(id, parentId),
    revoke: (owner, id) => grants.revoke(owner, id),
    authorize(token, request) {
      try { return grants.authorize(token, request); }
      catch (error) { if (error.code !== 'UNAUTHORIZED') throw error; return creationGrants.authorize(token, request); }
    },
  };
  const adapter = createDesktopAdapter({ ctx, grants: combinedGrants });
  const files = createPairFiles(dependencies.pairRoot ?? join(homedir(), '.acpx', 'dsh-pairings'));
  let jobs, listener, operations, creationStore, creationAdapter, creationRouter, ownerCreations, disposed = false;
  async function cleanup() {
    if (disposed) return; disposed = true;
    // Cut authority first; no cleanup error can retain access or skip later stages.
    grants.clear(); creationGrants.clear();
    const attempt = fn => Promise.resolve().then(fn);
    const stopOperations = Promise.allSettled([attempt(() => operations?.close()), attempt(() => ownerCreations?.close())]);
    await Promise.allSettled([attempt(() => adapter.dispose()), attempt(() => listener?.close()), attempt(() => creationRouter?.close())]);
    await Promise.allSettled([stopOperations, attempt(() => jobs?.close()), attempt(() => creationStore?.close())]);
    await Promise.allSettled([attempt(() => creationAdapter?.dispose())]);
    await Promise.allSettled([attempt(() => files.close())]);
  }
  try {
    jobs = await createDesktopJobs({ root, adapter, createProjection: createSessionProjection, grants: combinedGrants });
    const writers = dependencies.policyWriters ?? await loadPolicyWriters(config.runtimeDir);
    await registerCodexGuard(ctx, writers.turnSchema);
    creationStore = await createCreationStore({ root: config.creationsRoot ?? join(homedir(), '.acpx', 'dsh-desktop-creations'), grants: creationGrants, adapter: { provision: request => creationAdapter.provision(request) } });
    creationAdapter = createCreationAdapter({ ctx, lookupCreation: id => creationStore.lookupCreation(id), ...writers });
    creationRouter = createCreationRouter({ grants: creationGrants, store: creationStore, adapter, jobs, creationAdapter });
    const dispatch = { invoke: request => request.grant.kind === 'workspace-create' ? creationRouter.invoke(request) : jobs.invoke(request) };
    listener = await startBridgeListener({ grants: combinedGrants, adapter: dispatch, port: config.port ?? 0 });
    operations = createOwnerOperations({ sessions: ctx.sessions, grants, adapter, jobs, files, url: listener.url });
    ownerCreations = createOwnerCreationOperations({ ctx, grants: creationGrants, store: creationStore, files, url: listener.url });
    ctx.effect(() => cleanup, 'desktop-bridge: lifecycle');
    const registerRoutes = scope => {
      const connection = scope.connection;
      for (const [endpoints, handler] of [[['status', 'issue', 'revoke'], operations], [OWNER_CREATION_ENDPOINTS, ownerCreations]]) {
        for (const endpoint of endpoints) scope.effect(() => connection.fetch.register(createOwnerRoute(endpoint, connection, handler)), `desktop-bridge: owner ${endpoint}`);
      }
    };
    // Cordis resolves connection.admit()'s authentication service in the caller's
    // scope. Older carriers authenticate internally and have no registry to inject.
    if (ctx.get?.('connection.authentication')) await ctx.inject(['connection', 'connection.authentication'], registerRoutes);
    else registerRoutes(ctx);
  } catch (error) {
    await cleanup(); throw error;
  }
}
