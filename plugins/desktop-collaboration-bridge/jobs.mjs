import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { bridgeError } from './grants.mjs?bridge-cdx1';
import { desktopReplyDetails, desktopResult } from '../../integrations/collab-core/desktop-result.mjs?bridge-cdx1';
import { acquireOwnerLock } from '../../integrations/collab-core/owner-lock.mjs?bridge-cdx1';
import { publicText } from '../../integrations/collab-core/projection.mjs?bridge-cdx1';

// Local single-Host store, separate from collab-core's root. Root lock is exclusive
// for this instance's lifetime. Only a proved-dead local lock can be recovered.
// Journals recover pending jobs as unknown; no send replay or grant rebinding.
const MAX_FILE = 4 * 1024 * 1024, MAX_EVENTS = 2000, MAX_JOBS = 200;
const states = new Set(['accepted', 'running', 'completed', 'failed', 'cancelled', 'unknown']);
const resolved = state => ['completed', 'failed', 'cancelled'].includes(state);
const final = state => resolved(state) || state === 'unknown';
const attributable = job => job.attribution?.status === 'consumed' && job.attribution.turn !== null &&
  !job.attribution.mixed && !job.attribution.gap && !job.gap;
// Removing the exact queued request can settle cancellation only. It can
// never establish ownership of assistant messages or another terminal state.
const confirmed = (job, state) => attributable(job) || (state === 'cancelled' &&
  job.attribution?.status === 'removed' && job.attribution.queuedSeq !== null &&
  job.attribution.consumedSeq === null && job.attribution.turn === null &&
  !job.attribution.mixed && !job.attribution.gap && !job.gap);
const hash = value => createHash('sha256').update(value).digest('hex');
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => obj(value) && Object.keys(value).every(k => keys.includes(k));
const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const fail = (code, message) => { throw bridgeError(code, message); };
const scopeKeys = ['grantId', 'hostInstanceId', 'sessionId', 'clientId'];
const scopeOf = grant => Object.fromEntries(scopeKeys.map(key => [key, grant[key]]));
const sameScope = (a, b) => scopeKeys.every(key => a?.[key] === b?.[key]);
const copy = value => structuredClone(value);
const stamp = () => new Date().toISOString();

function attribution(value, job) {
  if (!obj(value) || value.requestId !== job.nativeRequestId || value.grantId !== job.grantId || !['unseen', 'queued', 'consumed', 'removed', 'ambiguous'].includes(value.status)) return null;
  return { status: value.status, requestId: job.nativeRequestId, grantId: job.grantId,
    messageId: typeof value.messageId === 'string' ? value.messageId.slice(0, 256) : null,
    queuedSeq: integer(value.queuedSeq) ? value.queuedSeq : null, consumedSeq: integer(value.consumedSeq) ? value.consumedSeq : null,
    turn: integer(value.turn) ? value.turn : null, mixed: value.mixed === true, gap: value.gap === true };
}
function publicEvent(value) {
  if (!obj(value) || value.visibility !== 'public' || typeof value.id !== 'string' || value.id.length > 256 || !integer(value.nativeSeq) || !['system', 'user', 'assistant'].includes(value.actor?.role)) return null;
  const p = value.payload, payload = {};
  if (!obj(p)) return null;
  if (['message.completed', 'message.delta', 'message.corrected'].includes(value.kind)) {
    if (typeof p.text !== 'string') return null;
    payload.text = publicText(p.text).slice(0, 100000);
    if (p.truncated === true || p.text.length > 100000) payload.truncated = true;
    if (p.interrupted === true) payload.interrupted = true;
  } else if (['tool.started', 'tool.updated', 'tool.completed', 'tool.failed'].includes(value.kind)) {
    if (['running', 'pending', 'in_progress', 'completed', 'failed', 'cancelled'].includes(p.status)) payload.status = p.status;
  } else if (['request.accepted', 'job.running', 'job.completed', 'job.failed', 'job.cancelled', 'job.unknown'].includes(value.kind)) {
    if (!states.has(p.state)) return null;
    payload.state = p.state;
    if (['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked', 'unknown'].includes(p.reason)) payload.reason = p.reason;
  } else return null;
  return { id: value.id, nativeSeq: value.nativeSeq, kind: value.kind, actor: { role: value.actor.role }, payload,
    occurredAt: typeof value.occurredAt === 'string' && Number.isFinite(Date.parse(value.occurredAt)) ? value.occurredAt : stamp(), visibility: 'public' };
}
const jobKeys = ['schemaVersion', 'jobId', ...scopeKeys, 'requestId', 'nativeRequestId', 'payloadHash', 'state', 'version', 'createdAt', 'updatedAt', 'accepted', 'events', 'nextSeq', 'baseSeq', 'snapshotVersion', 'gap', 'attribution', 'cursor', 'reason'];
function validateStored(job) {
  if (!exact(job, jobKeys) || job.schemaVersion !== 1 || !/^djob-[0-9a-f-]{36}$/.test(job.jobId) || !scopeKeys.every(k => id(job[k])) || !id(job.requestId) || !/^collab-[a-f0-9]{64}$/.test(job.nativeRequestId) || !/^[a-f0-9]{64}$/.test(job.payloadHash) || !states.has(job.state) || !integer(job.version) || !integer(job.snapshotVersion) || !integer(job.nextSeq) || !integer(job.baseSeq) || typeof job.accepted !== 'boolean' || typeof job.gap !== 'boolean' || typeof job.createdAt !== 'string' || typeof job.updatedAt !== 'string' || !Array.isArray(job.events) || job.events.length > MAX_EVENTS || (job.reason !== undefined && !['restart-unresolved', 'service-closed', 'follow-ended', 'observation-failed', 'admission-unconfirmed', 'projection-invalid', 'window-limit', 'session-mismatch'].includes(job.reason))) return false;
  if (job.attribution !== null && (!exact(job.attribution, ['status', 'requestId', 'grantId', 'messageId', 'queuedSeq', 'consumedSeq', 'turn', 'mixed', 'gap']) || JSON.stringify(attribution(job.attribution, job)) !== JSON.stringify(job.attribution))) return false;
  let seq = job.baseSeq;
  for (const e of job.events) {
    if (!exact(e, ['id', 'nativeSeq', 'kind', 'actor', 'payload', 'occurredAt', 'visibility', 'seq']) || e.seq !== ++seq || !exact(e.actor, ['role'])) return false;
    const projected = publicEvent(e);
    if (!projected || JSON.stringify(projected.payload) !== JSON.stringify(e.payload)) return false;
  }
  return seq === job.nextSeq && (job.cursor === null || integer(job.cursor) || job.cursor === -1);
}
function view(job) {
  const { events, payloadHash, ...visible } = job;
  return { ...copy(visible), ...desktopReplyDetails(job) };
}

/** async factory; injected adapter and projection only, no Host/model discovery. */
export async function createDesktopJobs({ root, adapter, createProjection, grants } = {}) {
  if (typeof root !== 'string' || !isAbsolute(root) || typeof adapter?.invoke !== 'function' || typeof adapter?.consumeInternalFollow !== 'function' || typeof createProjection !== 'function' || typeof grants?.lookup !== 'function') fail('INVALID_ADAPTER', 'Explicit absolute root, adapter, projection and registry required.');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) fail('BRIDGE_FAILED', 'Unsafe desktop job root.');
  const lockPath = join(root, 'jobs.lock');
  let lock;
  try { lock = await acquireOwnerLock(lockPath); } catch (e) { if (e.code === 'EEXIST') fail('SESSION_BUSY', 'Desktop job root is already owned or needs explicit crash-lock recovery.'); throw e; }
  const jobs = new Map(), active = new Map();
  let closed = false, chain = Promise.resolve();
  const serial = fn => { const result = chain.then(fn); chain = result.catch(() => {}); return result; };
  const file = jobId => { if (!/^djob-[0-9a-f-]{36}$/.test(jobId ?? '')) fail('INVALID_BODY', 'Invalid jobId.'); return join(root, `${jobId}.json`); };
  function current(grant, action) {
    if (closed) fail('BRIDGE_UNAVAILABLE', 'Desktop job service is closed.');
    const live = grants.lookup(grant?.grantId);
    if (!live || !sameScope(live, grant) || live.expiresAt !== grant.expiresAt || !Array.isArray(live.actions) || !live.actions.includes(action)) fail('UNAUTHORIZED', 'Current active grant required.');
    return live;
  }
  function authorizedJob(grant, action, jobId) {
    const live = current(grant, action), job = jobs.get(jobId);
    if (!job || !sameScope(job, live)) fail('GRANT_SCOPE_MISMATCH', 'Job is not bound to this exact active grant.');
    return job;
  }
  async function save(job) {
    const text = JSON.stringify(job);
    if (Buffer.byteLength(text) > MAX_FILE) fail('SESSION_BUSY', 'Desktop job storage cap reached.');
    const temp = join(root, `${job.jobId}.${randomUUID()}.tmp`);
    const fd = await open(temp, 'wx', 0o600);
    try { await fd.writeFile(text); await fd.sync(); } finally { await fd.close(); }
    await rename(temp, file(job.jobId));
    jobs.set(job.jobId, job);
  }
  // Called only under serial, after replay/conflict and session checks. Release
  // exactly one slot; a still-live grant must keep all its request identities.
  async function archiveOne() {
    const job = [...jobs.values()].find(j => resolved(j.state) && confirmed(j, j.state) && !grants.lookup(j.grantId));
    if (!job) fail('SESSION_BUSY', 'Desktop job store is full.');
    const source = file(job.jobId), archive = join(root, 'archive');
    try {
      await mkdir(archive, { recursive: true, mode: 0o700 });
      if (!(await lstat(archive)).isDirectory()) throw new Error();
      const before = await lstat(source, { bigint: true });
      if (!before.isFile() || !before.ino || before.size > MAX_FILE ||
          JSON.stringify(JSON.parse(await readFile(source, 'utf8'))) !== JSON.stringify(job)) throw new Error();
      const sameFile = info => info.isFile() && info.ino === before.ino && info.dev === before.dev;
      // link never replaces a file. After a crash between link and unlink, the
      // original archive name may already point to this exact journal.
      let target = join(archive, `${job.jobId}.json`);
      try { await link(source, target); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!sameFile(await lstat(target, { bigint: true }))) {
          target = join(archive, `${job.jobId}.${randomUUID()}.json`);
          await link(source, target);
        }
      }
      if (!sameFile(await lstat(target, { bigint: true })) || !sameFile(await lstat(source, { bigint: true }))) throw new Error();
      await unlink(source);
      jobs.delete(job.jobId);
    } catch { fail('BRIDGE_FAILED', 'Cannot safely archive desktop job.'); }
  }
  async function unknown(jobId, reason) {
    if (closed && reason !== 'service-closed') return; // Late callbacks must not write past lock release.
    const job = jobs.get(jobId);
    if (job && !final(job.state)) {
      try { await save({ ...job, state: 'unknown', reason, gap: true, version: job.version + 1, updatedAt: stamp() }); }
      finally { active.get(jobId)?.abort(); active.delete(jobId); }
    }
  }
  try {
    const names = (await readdir(root)).filter(name => /^djob-[0-9a-f-]{36}\.json$/.test(name));
    if (names.length > MAX_JOBS) fail('SESSION_BUSY', 'Desktop job count exceeds supported cap.');
    for (const name of names) {
      const path = join(root, name);
      const info = await lstat(path);
      if (!info.isFile() || info.size > MAX_FILE) fail('BRIDGE_FAILED', 'Invalid or oversized desktop job record.');
      let job;
      try { job = JSON.parse(await readFile(path, 'utf8')); } catch { fail('BRIDGE_FAILED', 'Unreadable desktop job record.'); }
      if (!validateStored(job) || name !== `${job.jobId}.json`) fail('BRIDGE_FAILED', 'Invalid desktop job record.');
      jobs.set(job.jobId, job);
      if (!final(job.state)) await unknown(job.jobId, 'restart-unresolved');
    }
  } catch (e) { await lock.release(); throw e; }

  async function ingest(grant, jobId, projection, frame) {
    // Verify native session snapshot identity BEFORE passing raw input to projection.
    if (frame?.type === 'snapshot' && frame.header?.id !== grant.sessionId) { await serial(() => unknown(jobId, 'session-mismatch')); return; }
    current(grant, 'events');
    const projected = projection.ingest(frame);
    await serial(async () => {
      const old = authorizedJob(grant, 'events', jobId);
      if (final(old.state)) return;
      const attr = attribution(projected?.attribution, old);
      if (!attr || !Array.isArray(projected.events)) { await unknown(jobId, 'projection-invalid'); return; }
      let job = { ...old, events: [...old.events], attribution: attr, cursor: Number.isSafeInteger(projected.cursor) ? projected.cursor : old.cursor, gap: old.gap || projected.gap === true || attr.gap, updatedAt: stamp() };
      if (projected.gaps?.includes('window-limit')) job.reason = 'window-limit';
      if (attr.status === 'removed' && old.attribution?.consumedSeq != null) job.gap = true;
      if (projected.reset === true) { job.events = []; job.baseSeq = job.nextSeq; job.snapshotVersion++; }
      const seen = new Set(job.events.map(e => e.id));
      for (const candidate of projected.events) {
        const e = publicEvent(candidate);
        if (!e) { job.gap = true; continue; }
        if (!attributable(job) && e.actor.role === 'assistant') continue;
        if (e.kind.startsWith('job.') && e.kind !== 'job.unknown' && !confirmed(job, e.payload.state)) continue;
        if (seen.has(e.id)) continue;
        if (job.events.length >= MAX_EVENTS || Buffer.byteLength(JSON.stringify(job)) + Buffer.byteLength(JSON.stringify(e)) > MAX_FILE - 4096) { job.gap = true; job.reason = 'window-limit'; break; }
        job.events.push({ ...e, seq: ++job.nextSeq }); seen.add(e.id);
      }
      if (projected.reset === true) job.state = 'accepted';
      if (job.reason === 'window-limit') job.state = 'unknown';
      else if (projected.state === 'running' && attr.status === 'consumed') job.state = 'running';
      else if (resolved(projected.state)) job.state = confirmed(job, projected.state) ? projected.state : 'unknown';
      else if (projected.state === 'unknown' || attr.status === 'ambiguous') job.state = 'unknown';
      if (job.state !== old.state) job.version++;
      await save(job);
      // Stop at explicit terminal attribution. Later history replacements are not
      // followed in this minimal version; this limitation is included in results.
      if (final(job.state)) { active.get(jobId)?.abort(); active.delete(jobId); }
    });
  }
  async function start(grant, args, jobId, control) {
    // Start passive follow first. Awaiting subscribe is impossible for this adapter
    // seam (it resolves only at stream end); snapshot baseline includes durable inbox
    // requests, so an admission-before-subscribe race is reconciled without resending.
    let follow;
    try {
      current(grant, 'send');
      if (grant.actions.includes('events')) {
        const projection = createProjection({ requestId: jobs.get(jobId).nativeRequestId, grantId: grant.grantId, clientId: grant.clientId });
        follow = Promise.resolve().then(() => adapter.consumeInternalFollow(grant.grantId, frame => ingest(grant, jobId, projection, frame), { signal: control.signal }))
          .then(() => serial(() => unknown(jobId, 'follow-ended')), () => serial(() => unknown(jobId, 'observation-failed')));
        void follow.catch(() => { control.abort(); }); // Observe even while invoke is pending.
      }
      const receipt = await adapter.invoke({ grant, action: 'send', args, signal: control.signal });
      await serial(async () => {
        if (closed || !jobs.has(jobId)) return; // A terminal job may already be archived.
        const job = jobs.get(jobId);
        if (receipt?.accepted !== true) { await unknown(jobId, 'admission-unconfirmed'); return; }
        await save({ ...job, accepted: true, updatedAt: stamp() });
      });
      if (follow) await follow;
    } catch { await serial(() => unknown(jobId, 'admission-unconfirmed')); control.abort(); }
    finally { control.abort(); active.delete(jobId); if (follow) void follow.catch(() => {}); }
  }
  return {
    async invoke({ grant, action, args } = {}) {
      current(grant, action);
      if (!['send', 'status', 'events', 'result'].includes(action) || !obj(args)) fail('INVALID_BODY', 'Unsupported desktop job request.');
      if (action === 'send') {
        if (!exact(args, ['requestId', 'prompt']) || !id(args.requestId) || args.requestId.length > 128 || typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 200000 || args.prompt.includes('\0')) fail('INVALID_BODY', 'Stable requestId and bounded prompt required.');
        let created = false;
        const job = await serial(async () => {
          const live = current(grant, 'send');
          const payloadHash = hash(args.prompt);
          const existing = [...jobs.values()].find(j => j.grantId === live.grantId && j.requestId === args.requestId);
          if (existing) { if (!sameScope(existing, live) || existing.payloadHash !== payloadHash) fail('REQUEST_CONFLICT', 'Request identity already has different payload or scope.'); return existing; }
          // Session identity survives Host restarts and re-pairing. The busy
          // verdict grants no read access to the earlier request or grant.
          if ([...jobs.values()].some(j => j.sessionId === live.sessionId && !resolved(j.state))) fail('SESSION_BUSY', 'Session has an active or unresolved desktop job; this version does not queue or resubmit.');
          if (jobs.size >= MAX_JOBS) { await archiveOne(); current(grant, 'send'); }
          const time = stamp();
          const job = { schemaVersion: 1, jobId: `djob-${randomUUID()}`, ...scopeOf(live), requestId: args.requestId,
            nativeRequestId: `collab-${hash(`${live.grantId}:${args.requestId}`)}`, payloadHash, state: 'accepted', accepted: false,
            version: 1, createdAt: time, updatedAt: time, events: [], nextSeq: 0, baseSeq: 0, snapshotVersion: 0, gap: false, attribution: null, cursor: null };
          await save(job); created = true; return job;
        });
        if (created) {
          const control = new AbortController(); active.set(job.jobId, control);
          void new Promise(resolve => setImmediate(resolve)).then(() => { if (!closed) return start(copy(grant), { ...args }, job.jobId, control); }).catch(() => {});
        }
        return view(job);
      }
      if (!exact(args, action === 'events' ? ['jobId', 'afterSeq', 'limit'] : ['jobId'])) fail('INVALID_BODY', 'Unsupported read fields.');
      return serial(() => {
        const job = authorizedJob(grant, action, args.jobId);
        if (action === 'status') return view(job);
        if (action === 'result') return { jobId: job.jobId, state: job.state, accepted: job.accepted, attribution: copy(job.attribution), gap: job.gap, result: desktopResult(job) };
        const afterSeq = args.afterSeq ?? 0, limit = args.limit ?? 100;
        if (!integer(afterSeq) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('INVALID_BODY', 'Invalid cursor or limit.');
        const reset = (job.snapshotVersion > 0 && afterSeq <= job.baseSeq) || afterSeq > job.nextSeq;
        const cursor = reset ? job.baseSeq : afterSeq;
        const events = job.events.filter(e => e.seq > cursor).slice(0, limit);
        return { jobId: job.jobId, events: copy(events), nextSeq: events.at(-1)?.seq ?? cursor, hasMore: events.length > 0 && events.at(-1).seq < job.nextSeq, snapshotVersion: job.snapshotVersion, reset, gap: job.gap, state: job.state };
      });
    },
    async readSession({ currentGrant, sessionId } = {}) {
      return serial(() => { const live = current(currentGrant, 'status'); if (sessionId !== live.sessionId) fail('GRANT_SCOPE_MISMATCH', 'Session must match current grant.'); return { jobs: [...jobs.values()].filter(job => sameScope(job, live)).map(view) }; });
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const control of active.values()) control.abort();
      try { await serial(async () => { for (const job of jobs.values()) if (!final(job.state)) await unknown(job.jobId, 'service-closed'); }); }
      finally { await lock.release(); }
    },
  };
}
