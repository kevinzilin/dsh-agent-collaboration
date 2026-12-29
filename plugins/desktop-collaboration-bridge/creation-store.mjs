import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, lstat, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { acquireOwnerLock } from '../../integrations/collab-core/owner-lock.mjs?bridge-cdx1';
import { bridgeError } from './grants.mjs?bridge-cdx1';
import { validCreationParent, validCreationModel, sameCreationModel } from './creation-grants.mjs?bridge-cdx1';

/** V2 durable creation ledger. No native session is created by loading this module.
 * createCreationStore({root,grants,adapter}) uses an exclusive root lock; adapter must
 * implement provision({operationId,candidateSessionId,grant,model,signal}).
 * invoke({grant,action,args}) supports create {requestId,model?}, createStatus
 * {requestId}, listCreated {offset?,limit?}. All require the same ACTIVE parent.
 * Views: {creationId,operationId,requestId,state,createdAt,updatedAt,sessionId?,
 * childHandle?,reason?}; list returns {items,offset,hasMore}. create is asynchronous,
 * separate from send; ready only follows confirmed provision of the reserved ID.
 * lookupCreation(operationIdOrSessionId) is HOST-ONLY synchronous, returning durable
 * {operationId,candidateSessionId,sessionId?,state,grant,model,active}; no bearer.
 * Policies survive restart for guards, authority does not. Unknown is never replayed.
 */
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const exact = (x, keys) => obj(x) && Object.keys(x).every(k => keys.includes(k));
const id = x => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const opId = x => typeof x === 'string' && /^create-[a-f0-9-]{36}$/.test(x);
const sid = x => typeof x === 'string' && /^collab-created-[a-f0-9-]{36}$/.test(x);
const hash = x => createHash('sha256').update(x).digest('hex');
const copy = x => structuredClone(x);
const fail = code => { throw bridgeError(code, `Creation operation unavailable (${code}).`); };
const states = ['prepared', 'invoking', 'ready', 'unknown'];
const reasons = ['restart-unresolved', 'service-closed', 'authorization-ended', 'provision-unconfirmed', 'identity-mismatch', 'storage-unconfirmed'];
const canonicalModel = x => ({ provider: x.provider, model: x.model, ...(x.reasoningEffort === undefined ? {} : { reasoningEffort: x.reasoningEffort }) });
const publicView = r => ({ creationId: r.operationId, operationId: r.operationId, requestId: r.requestId, state: r.state, createdAt: r.createdAt, updatedAt: r.updatedAt, ...(r.sessionId ? { sessionId: r.sessionId } : {}), ...(r.childHandle ? { childHandle: r.childHandle } : {}), ...(r.reason ? { reason: r.reason } : {}) });
function validRecord(r) {
  return exact(r, ['schemaVersion', 'operationId', 'requestId', 'payloadHash', 'candidateSessionId', 'grant', 'model', 'state', 'createdAt', 'updatedAt', 'sessionId', 'childHandle', 'reason']) && r.schemaVersion === 2 && opId(r.operationId) && id(r.requestId) && /^[a-f0-9]{64}$/.test(r.payloadHash) && sid(r.candidateSessionId) && validCreationParent(r.grant) && validCreationModel(r.model) && r.grant.models.some(m => sameCreationModel(m, r.model)) && states.includes(r.state) && Number.isSafeInteger(r.createdAt) && Number.isSafeInteger(r.updatedAt) && (r.sessionId === undefined || r.sessionId === r.candidateSessionId) && (r.childHandle === undefined || /^child-[a-f0-9-]{36}$/.test(r.childHandle)) && (r.reason === undefined || reasons.includes(r.reason)) && (r.state !== 'ready' || r.sessionId === r.candidateSessionId);
}
// Keep both lookup keys without loading historical grants on every Host start.
// The two archive names refer to ONE immutable record. Archived scopes are
// always inactive, even if a caller still has a reference to their old grant.
function archivedRecord(directory, identity) {
  if (typeof identity !== 'string' || (!sid(identity) && !opId(identity))) return null;
  let fd;
  try {
    if (!lstatSync(directory).isDirectory()) fail('BRIDGE_FAILED');
    const path = join(directory, `${identity}.json`);
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.size > 128n * 1024n) fail('BRIDGE_FAILED');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd, { bigint: true });
    if (stat.ino !== info.ino || stat.dev !== info.dev || stat.size !== info.size) fail('BRIDGE_FAILED');
    const data = Buffer.alloc(Number(info.size) + 1);
    if (readSync(fd, data, 0, data.length, 0) !== Number(info.size)) fail('BRIDGE_FAILED');
    const r = JSON.parse(data.toString('utf8', 0, data.length - 1));
    if (!validRecord(r) || r.state !== 'ready' || !r.childHandle || r.reason || ![r.operationId, r.sessionId].includes(identity)) fail('BRIDGE_FAILED');
    return r;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('BRIDGE_FAILED');
  } finally { if (fd !== undefined) closeSync(fd); }
}

export async function createCreationStore({ root, grants, adapter, clock = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, capacity = 1000 } = {}) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000) fail('INVALID_ADAPTER');
  if (!isAbsolute(root ?? '') || typeof grants?.lookup !== 'function' || typeof grants?.derive !== 'function' || typeof adapter?.provision !== 'function') fail('INVALID_ADAPTER');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) fail('BRIDGE_FAILED');
  const lockPath = join(root, 'creations.lock');
  let lock;
  try { lock = await acquireOwnerLock(lockPath); } catch (e) { if (e.code === 'EEXIST') fail('SESSION_BUSY'); throw e; }
  const records = new Map(), active = new Map(), pending = new Set();
  let closed = false, chain = Promise.resolve();
  const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const file = operationId => { if (!opId(operationId)) fail('INVALID_BODY'); return join(root, `${operationId}.json`); };
  const archive = join(root, 'archive');
  async function makeRoom() {
    if (records.size < capacity) return;
    const r = [...records.values()].filter(r => r.state === 'ready' && r.childHandle && !r.reason &&
      !active.has(r.operationId) && !grants.lookup(r.grant.grantId)).sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (!r) fail('SESSION_BUSY');
    await mkdir(archive, { recursive: true, mode: 0o700 });
    if (!(await lstat(archive)).isDirectory()) fail('BRIDGE_FAILED');
    const source = file(r.operationId), before = await lstat(source, { bigint: true });
    if (!before.isFile() || before.ino === 0n || before.size > 128n * 1024n) fail('BRIDGE_FAILED');
    // A crash between links leaves the original in place. Only resume links
    // to that exact file; never overwrite an existing history or move unknowns.
    for (const key of [r.operationId, r.sessionId]) {
      const dest = join(archive, `${key}.json`);
      try { await link(source, dest); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const linked = await lstat(dest, { bigint: true });
      if (!linked.isFile() || linked.dev !== before.dev || linked.ino !== before.ino) fail('BRIDGE_FAILED');
    }
    if (JSON.stringify(archivedRecord(archive, r.operationId)) !== JSON.stringify(r)) fail('BRIDGE_FAILED');
    const currentSource = await lstat(source, { bigint: true });
    if (!currentSource.isFile() || currentSource.dev !== before.dev || currentSource.ino !== before.ino) fail('BRIDGE_FAILED');
    await unlink(source); records.delete(r.operationId);
  }
  function current(g, action) {
    const live = grants.lookup(g?.grantId);
    if (closed || !live || live.kind !== 'workspace-create' || !validCreationParent(live) || JSON.stringify(live) !== JSON.stringify(g) || !live.actions.includes(action)) fail('UNAUTHORIZED');
    return live;
  }
  async function save(r) {
    if (!validRecord(r)) fail('BRIDGE_FAILED');
    const text = JSON.stringify(r);
    if (Buffer.byteLength(text) > 128 * 1024) fail('BRIDGE_FAILED');
    const temp = join(root, `${r.operationId}.${randomUUID()}.tmp`);
    const fd = await open(temp, 'wx', 0o600);
    try { await fd.writeFile(text); await fd.sync(); } finally { await fd.close(); }
    await rename(temp, file(r.operationId)); records.set(r.operationId, copy(r));
  }
  async function markUnknown(operationId, reason) {
    const r = records.get(operationId);
    if (!r || r.state === 'ready' || r.state === 'unknown') return;
    const next = { ...r, state: 'unknown', reason, updatedAt: clock() };
    // If disk fails, retain fail-closed in-memory state; restart sees invoking and
    // also becomes unknown. Never re-provision because persistence was uncertain.
    try { await save(next); } catch { records.set(operationId, next); }
  }
  try {
    const names = (await readdir(root)).filter(x => /^create-[a-f0-9-]{36}\.json$/.test(x));
    if (names.length > capacity) fail('SESSION_BUSY');
    const seen = new Set();
    for (const name of names) {
      const path = join(root, name), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024) fail('BRIDGE_FAILED');
      let r; try { r = JSON.parse(await readFile(path, 'utf8')); } catch { fail('BRIDGE_FAILED'); }
      if (!validRecord(r) || name !== `${r.operationId}.json` || seen.has(`${r.grant.grantId}:${r.requestId}`) || [...records.values()].some(x => x.candidateSessionId === r.candidateSessionId)) fail('BRIDGE_FAILED');
      seen.add(`${r.grant.grantId}:${r.requestId}`); records.set(r.operationId, r);
      if (r.state === 'prepared' || r.state === 'invoking') await markUnknown(r.operationId, 'restart-unresolved');
    }
  } catch (e) { await lock.release(); throw e; }
  const removeListener = grants.onRevoke?.(grantId => {
    for (const [operationId, entry] of active) if (entry.grantId === grantId) { entry.control.abort(); void serial(() => markUnknown(operationId, 'authorization-ended')); }
  });
  async function run(operationId, control) {
    let timer;
    try {
      const r = await serial(async () => {
        const r = records.get(operationId); current(r.grant, 'create');
        control.signal.throwIfAborted(); const next = { ...r, state: 'invoking', updatedAt: clock() }; await save(next); return next;
      });
      timer = setTimer(() => { control.abort(); void serial(() => markUnknown(operationId, 'authorization-ended')); }, Math.max(1, r.grant.expiresAt - clock())); timer?.unref?.();
      current(r.grant, 'create'); control.signal.throwIfAborted();
      let rejectAborted;
      const aborted = new Promise((_, reject) => { rejectAborted = () => reject(bridgeError('UNAUTHORIZED', 'Creation authority ended.')); control.signal.addEventListener('abort', rejectAborted, { once: true }); });
      let result;
      try {
        // Abort observation even if the native operation cannot cancel. Its late
        // settlement remains observed, but must never revive authority or replay.
        result = await Promise.race([Promise.resolve().then(() => { control.signal.throwIfAborted(); return adapter.provision({ operationId, candidateSessionId: r.candidateSessionId, grant: copy(r.grant), model: copy(r.model), signal: control.signal }); }), aborted]);
      } finally { control.signal.removeEventListener('abort', rejectAborted); }
      await serial(async () => {
        const latest = records.get(operationId);
        if (closed || control.signal.aborted || latest.state === 'unknown') { await markUnknown(operationId, 'authorization-ended'); return; }
        current(r.grant, 'create');
        if (result?.sessionId !== r.candidateSessionId) { await markUnknown(operationId, 'identity-mismatch'); return; }
        // Persist verified provisioning before minting a child. A crash here leaves
        // a safe durable session but never restores authority automatically.
        const ready = { ...latest, state: 'ready', sessionId: result.sessionId, updatedAt: clock() }; await save(ready);
        try {
          const child = grants.derive(r.grant.grantId, { creationId: operationId, sessionId: result.sessionId });
          await save({ ...ready, childHandle: child.grantId });
        } catch {
          // A child whose durable receipt is uncertain must not retain authority.
          grants.retire(r.grant.grantId);
          records.set(operationId, { ...ready, reason: 'storage-unconfirmed' });
        }
      });
    } catch { await serial(() => markUnknown(operationId, control.signal.aborted ? 'authorization-ended' : 'provision-unconfirmed')); }
    finally { clearTimer(timer); active.delete(operationId); }
  }
  return {
    lookupCreation(identity) {
      const current = records.get(identity) ?? [...records.values()].find(x => x.candidateSessionId === identity || x.sessionId === identity);
      const r = current ?? archivedRecord(archive, identity);
      if (!r) return null;
      return { operationId: r.operationId, candidateSessionId: r.candidateSessionId, ...(r.sessionId ? { sessionId: r.sessionId } : {}), state: r.state, grant: copy(r.grant), model: copy(r.model), active: !!current && !closed && !!grants.lookup(r.grant.grantId) };
    },
    async invoke({ grant, action, args } = {}) {
      current(grant, action);
      if (!['create', 'createStatus', 'listCreated'].includes(action) || !obj(args)) fail('INVALID_BODY');
      if (action === 'listCreated') {
        if (!exact(args, ['offset', 'limit'])) fail('INVALID_BODY');
        const offset = args.offset ?? 0, limit = args.limit ?? 20;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('INVALID_BODY');
        return serial(() => { current(grant, action); const all = [...records.values()].filter(r => r.grant.grantId === grant.grantId); return { items: all.slice(offset, offset + limit).map(publicView), offset, hasMore: offset + limit < all.length }; });
      }
      if (!exact(args, action === 'create' ? ['requestId', 'model'] : ['requestId']) || !id(args.requestId)) fail('INVALID_BODY');
      return serial(async () => {
        current(grant, action);
        const existing = [...records.values()].find(r => r.grant.grantId === grant.grantId && r.requestId === args.requestId);
        if (action === 'createStatus') { if (!existing) fail('GRANT_SCOPE_MISMATCH'); return publicView(existing); }
        const model = args.model ?? grant.defaultModel;
        if (!validCreationModel(model)) fail('INVALID_BODY');
        if (!grant.models.some(m => sameCreationModel(m, model))) fail('MODEL_NOT_ALLOWED');
        const payloadHash = hash(JSON.stringify({ model: canonicalModel(model) }));
        if (existing) { if (existing.payloadHash !== payloadHash) fail('REQUEST_CONFLICT'); return publicView(existing); }
        const owned = [...records.values()].filter(r => r.grant.grantId === grant.grantId);
        if (owned.length >= grant.maxSessions || owned.filter(r => ['prepared', 'invoking', 'unknown'].includes(r.state)).length >= grant.maxConcurrent) fail('SESSION_BUSY');
        await makeRoom(); current(grant, action);
        const now = clock(), r = { schemaVersion: 2, operationId: `create-${randomUUID()}`, requestId: args.requestId, payloadHash, candidateSessionId: `collab-created-${randomUUID()}`, grant: copy(grant), model: canonicalModel(model), state: 'prepared', createdAt: now, updatedAt: now };
        await save(r);
        const control = new AbortController(); active.set(r.operationId, { control, grantId: grant.grantId });
        const work = new Promise(resolve => setImmediate(resolve)).then(() => run(r.operationId, control)); pending.add(work); void work.finally(() => pending.delete(work)).catch(() => {});
        return publicView(r);
      });
    },
    async close() {
      if (closed) return; closed = true; removeListener?.();
      for (const entry of active.values()) entry.control.abort();
      await serial(async () => { for (const r of records.values()) if (r.state === 'prepared' || r.state === 'invoking') await markUnknown(r.operationId, 'service-closed'); });
      await Promise.allSettled([...pending]);
      await lock.release();
    },
  };
}
