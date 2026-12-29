import { constants, mkdir, open, readFile, readdir, rename, unlink, stat, lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { validFailureDetails, publicTurnModels } from './projection.mjs';
import { publicWorkspaceHealth, snapshotEvidence } from './observation-details.mjs';

export function fault(code, message) { return Object.assign(new Error(message), { code }); }
export function alive(owner) {
  if (!owner || owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return true; // unknown is not dead
  try { process.kill(owner.pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}
export const terminal = state => ['completed', 'failed', 'cancelled', 'unknown'].includes(state);
const states = new Set(['accepted', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'unknown']);
const keysOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
function validRecord(record) {
  if (!keysOnly(record, ['schemaVersion', 'job', 'events', 'result']) || record.schemaVersion !== 1 || !Array.isArray(record.events)) return false;
  if (Object.hasOwn(record, 'job')) {
    const j = record.job;
    if (!keysOnly(j, ['schemaVersion', 'jobId', 'channelId', 'requestId', 'backend', 'cwd', 'session', 'state', 'version', 'createdAt', 'updatedAt', 'observationGap', 'owner', 'payloadHash', 'sourceBackend', 'transport', 'metadataOnly', 'turnModels']) || j.schemaVersion !== 1 || !states.has(j.state) || !['codex', 'antigravity', 'dsh'].includes(j.backend) || (j.sourceBackend !== undefined && !['codex', 'antigravity', 'dsh'].includes(j.sourceBackend)) || (j.transport !== undefined && !['acp', 'desktop-bridge'].includes(j.transport)) || !Number.isSafeInteger(j.version) || j.version < 1 || !keysOnly(j.owner, ['pid', 'host', 'token']) || !/^[a-f0-9]{64}$/.test(j.payloadHash)) return false;
    if (j.turnModels !== undefined && (j.metadataOnly || !isDeepStrictEqual(j.turnModels, publicTurnModels(j.turnModels)))) return false;
    if (j.metadataOnly !== undefined && (j.metadataOnly !== true || j.sourceBackend !== 'dsh' || j.transport !== 'acp' || !['codex', 'antigravity'].includes(j.backend))) return false;
    if (!['jobId', 'channelId', 'requestId', 'cwd', 'session', 'createdAt', 'updatedAt'].every(key => typeof j[key] === 'string')) return false;
  }
  for (const e of record.events) {
    if (!keysOnly(e, ['schemaVersion', 'channelId', 'jobId', 'requestId', 'seq', 'occurredAt', 'kind', 'actor', 'visibility', 'payload', 'messageId', 'toolCallId']) || e.schemaVersion !== 1 || e.visibility !== 'public' || !keysOnly(e.actor, ['backend', 'role']) || !['system', 'user', 'assistant'].includes(e.actor.role) || !['client', 'codex', 'antigravity', 'dsh'].includes(e.actor.backend)) return false;
    if (!['channelId', 'jobId', 'requestId', 'occurredAt', 'kind'].every(key => typeof e[key] === 'string') || (e.messageId !== undefined && typeof e.messageId !== 'string') || (e.toolCallId !== undefined && typeof e.toolCallId !== 'string')) return false;
    let allowed;
    if (['message.started', 'message.delta', 'message.completed', 'message.corrected'].includes(e.kind)) {
      allowed = ['text', 'truncated'];
      if (typeof e.payload?.text !== 'string') return false;
    } else if (['tool.started', 'tool.updated', 'tool.completed', 'tool.failed'].includes(e.kind)) {
      allowed = ['status', 'toolKind', 'exitCode'];
      if (e.kind === 'tool.updated' && Object.hasOwn(e.payload ?? {}, 'updateCount')) {
        const count = e.payload.updateCount;
        if (!Number.isSafeInteger(count) || count < 2 || count > 256) return false;
        allowed.push('updateCount');
      }
    } else if (['request.accepted', 'job.running', 'job.cancelling', 'job.completed', 'job.failed', 'job.cancelled', 'job.unknown', 'job.state'].includes(e.kind)) {
      allowed = ['state', 'version'];
      if (!states.has(e.payload?.state)) return false;
    } else if (e.kind === 'observation.gap') allowed = ['reason', 'code', 'droppedEvents', 'deliveryUncertain'];
    else return false;
    if (!keysOnly(e.payload, allowed)) return false;
    if (Object.values(e.payload).some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value))) return false;
  }
  if (Object.hasOwn(record, 'result')) {
    const r = record.result;
    if (!keysOnly(r, ['answer', 'limitations', 'warnings', 'error', 'eventGap', 'truncated', 'workspaceHealth']) || typeof r.answer !== 'string' || !Array.isArray(r.limitations) || !r.limitations.every(v => typeof v === 'string')) return false;
    if (Object.hasOwn(r, 'workspaceHealth')) {
      const safe = publicWorkspaceHealth(r.workspaceHealth, record.job?.backend);
      if (!safe || !keysOnly(r.workspaceHealth, Object.keys(safe))) return false;
    }
    if (r.truncated !== undefined && typeof r.truncated !== 'boolean') return false;
    if (r.warnings && (!Array.isArray(r.warnings) || !r.warnings.every(v => typeof v === 'string'))) return false;
    if (r.error && (!keysOnly(r.error, ['code', 'message', 'details']) || typeof r.error.code !== 'string' || typeof r.error.message !== 'string' || (r.error.details !== undefined && !validFailureDetails(r.error.code, r.error.details)))) return false;
    if (r.eventGap && (!keysOnly(r.eventGap, ['code', 'droppedEvents', 'deliveryUncertain']) || typeof r.eventGap.code !== 'string' || r.eventGap.deliveryUncertain !== true || (r.eventGap.droppedEvents !== null && !Number.isSafeInteger(r.eventGap.droppedEvents)))) return false;
  }
  return true;
}

const identityFields = ['jobId', 'channelId', 'requestId', 'backend', 'session', 'cwd', 'payloadHash', 'sourceBackend', 'transport', 'metadataOnly'];
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameStamp = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const changed = () => fault('STORE_CHANGED', 'Job journal changed during access; execution is blocked.');
const corrupt = () => fault('STORE_CORRUPT', 'Invalid complete journal record; execution is blocked.');
const big = { bigint: true };
function safeResult(result, job) {
  if (!result || !job || job.metadataOnly || !Object.hasOwn(result, 'workspaceHealth')) return result;
  const workspaceHealth = publicWorkspaceHealth(result.workspaceHealth, job.backend);
  return workspaceHealth ? { ...result, workspaceHealth } : { ...result, workspaceHealth: undefined };
}

// Parse into a private delta. A bad final line must not advance even one event
// of the previously validated prefix. seq is also the (one-based) page index.
function parseRecords(id, bytes, prefix) {
  let job = prefix?.job, result = prefix?.result ?? null;
  const offset = prefix?.events.length ?? 0, events = [];
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(10, start);
      if (end < 0) throw corrupt();
      const record = JSON.parse(decoder.decode(bytes.subarray(start, end)));
      start = end + 1;
      if (!validRecord(record)) throw corrupt();
      if (record.job) {
        if (job && identityFields.some(key => job[key] !== record.job[key])) throw corrupt();
        job = record.job;
      }
      if (job?.jobId !== id) throw corrupt();
      if (job.metadataOnly && record.result?.workspaceHealth) throw corrupt();
      if (record.result) result = record.result;
      for (const e of record.events) {
        if (e.seq !== offset + events.length + 1 || e.jobId !== id || e.channelId !== job.channelId || e.requestId !== job.requestId) throw corrupt();
        events.push(e);
      }
    }
  } catch { throw corrupt(); }
  return { job, result, events };
}

// A stamp observed in the same clock tick as a write is ambiguous (including
// NTFS on Windows). Never promote it just because a later lookup is older:
// require actual byte verification after the tick, or a new durable append.
function stableStamp(stamp) {
  const cutoff = BigInt(Date.now() - (process.platform === 'win32' ? 2 : 0)) * 1000000n;
  return stamp.ino !== 0n && stamp.ctimeNs % 1000000n !== 0n && stamp.ctimeNs < cutoff && stamp.mtimeNs < cutoff;
}

export function createStore(root, { readOnly = false } = {}) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw fault('INVALID_ROOT', 'An explicit absolute storage root is required.');
  const jobsDir = join(root, 'jobs');
  const lockPath = join(root, 'transaction.lock');
  const lockOwner = { pid: process.pid, host: hostname(), token: randomUUID() };
  const ready = readOnly ? Promise.resolve() : mkdir(jobsDir, { recursive: true });
  const jobPath = id => {
    if (!/^job-[0-9a-f-]{36}$/.test(id ?? '')) throw fault('INVALID_JOB_ID', 'Invalid job identifier.');
    return join(jobsDir, `${id}.jsonl`);
  };
  async function transaction(fn) {
    if (readOnly) throw fault('READ_ONLY', 'Reader cannot mutate the store.');
    await ready;
    let handle;
    const deadline = Date.now() + 5000;
    while (!handle) {
      try { handle = await open(lockPath, 'wx', 0o600); }
      catch (e) {
        // Windows can report EPERM for a just-unlinked delete-pending lock, not
        // EEXIST. Retry only this local contention window; never remove a lock.
        const deletePending = process.platform === 'win32' && e.code === 'EPERM';
        if (e.code !== 'EEXIST' && !deletePending) throw e;
        // Never unlink a lock based on age or PID alone: an ABA replacement could
        // delete another writer's lock. Crash leftovers require operator inspection.
        if (Date.now() >= deadline) {
          if (deletePending) throw e;
          throw fault('STORE_LOCKED', 'Store lock is held or left by an interrupted writer; inspect it before manual recovery.');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    try { await handle.writeFile(JSON.stringify(lockOwner)); return await fn(); }
    finally { await handle.close(); await unlink(lockPath); }
  }
  // Called inside the admission transaction (except read-only observations).
  // Canonical DSH identities and exact ACP identities already have stable hashes.
  // A reservation is not a lease: even a torn file or dead owner blocks this
  // channel. Never remove it by age, PID or service shutdown.
  function controlPath(channelId) {
    if (!/^ch-[0-9a-f]{64}$/.test(channelId)) throw fault('INVALID_INPUT', 'Invalid control channel.');
    return join(root, `${channelId}.control`);
  }
  async function assertNoControl(channelId) {
    try { await lstat(controlPath(channelId)); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    throw fault('CHANNEL_BUSY', 'Channel has an active or unresolved control operation.');
  }
  async function reserveControl(channelId) {
    if (readOnly) throw fault('READ_ONLY', 'Reader cannot reserve a channel.');
    const token = randomUUID();
    let handle;
    try { handle = await open(controlPath(channelId), 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw fault('CHANNEL_BUSY', 'Channel has an active or unresolved control operation.');
      throw error;
    }
    try {
      await handle.writeFile(JSON.stringify({ schemaVersion: 1, channelId, token, pid: process.pid, host: hostname() }));
      await handle.sync();
    } finally { await handle.close(); }
    return token;
  }
  async function releaseControl(channelId, token) {
    if (readOnly) throw fault('READ_ONLY', 'Reader cannot release a channel.');
    const path = controlPath(channelId);
    let record;
    try { record = JSON.parse(await readFile(path, 'utf8')); }
    catch { throw fault('CHANNEL_BUSY', 'Control reservation could not be verified.'); }
    if (record?.schemaVersion !== 1 || record.channelId !== channelId || typeof token !== 'string' || record.token !== token) {
      throw fault('CHANNEL_BUSY', 'Control reservation owner changed; no release attempted.');
    }
    await unlink(path);
  }
  async function ids() {
    let names;
    try { names = await readdir(jobsDir); } catch (e) { if (!readOnly || e.code !== 'ENOENT') throw e; names = []; }
    const ids = names.filter(x => /^job-[0-9a-f-]{36}\.jsonl$/.test(x)).map(x => x.slice(0, -6));
    const present = new Set(ids);
    for (const id of catalog.keys()) if (!present.has(id)) dropSummary(id);
    return ids;
  }
  // A sequential scan larger than an LRU can miss every time. Keep a fixed
  // working set of stable summaries and bypass excess rows until space frees.
  const catalog = new Map();
  let catalogBytes = 0;
  function dropSummary(id) {
    const old = catalog.get(id);
    if (old) { catalogBytes -= old.bytes; catalog.delete(id); }
  }
  // Per store, never per process. Bound retained journals by count AND serialized
  // bytes. Prefer dropping terminal history over evicting a live writer on list().
  const cache = new Map(), pending = new Map();
  const budget = 64 * 1024 * 1024;
  let retained = 0;
  function dropJournal(id) {
    const old = cache.get(id);
    if (old) { retained -= old.validBytes; cache.delete(id); }
  }
  function forget(id) { dropJournal(id); dropSummary(id); }
  function remember(id, prefix, delta, digest, validBytes, stamp, stable, retain = true) {
    dropJournal(id);
    const summary = catalog.get(id);
    if (summary && (!stable || !sameStamp(summary.stamp, stamp))) dropSummary(id);
    const events = prefix?.events ?? [], gapEvents = prefix?.gapEvents ?? [];
    for (const event of delta.events) {
      events.push(event);
      if (event.kind === 'observation.gap') gapEvents.push(event);
    }
    const entry = { job: delta.job, result: delta.result, events, gapEvents, digest, validBytes, stamp, stable, tail: BigInt(validBytes) < stamp.size };
    if (retain && validBytes <= budget) {
      cache.set(id, entry); retained += validBytes;
      while (cache.size > 64 || retained > budget) {
        const victim = [...cache].find(([, item]) => terminal(item.job.state));
        dropJournal(victim?.[0] ?? cache.keys().next().value);
      }
    }
    return entry;
  }
  // Polling is outside the root writer lock. Serialize just one journal's cache
  // publication and snapshot copy so a late read cannot undo a successful append.
  async function access(id, fn) {
    const path = jobPath(id);
    const run = (pending.get(id) ?? Promise.resolve()).then(() => fn(path));
    const done = run.catch(() => { forget(id); });
    pending.set(id, done);
    try { return await run; }
    catch (e) { if (e.code === 'ENOENT') throw fault('JOB_NOT_FOUND', 'Job not found.'); throw e; }
    finally { if (pending.get(id) === done) pending.delete(id); }
  }
  async function load(id, path, { observing = false, firstStamp, summary = false } = {}) {
    const cached = cache.get(id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = attempt === 0 && firstStamp ? firstStamp : await stat(path, big);
      if (cached?.stable && sameStamp(cached.stamp, before)) {
        // Another job may have evicted this entry while stat was pending.
        if (cache.get(id) === cached) { cache.delete(id); cache.set(id, cached); }
        return cached;
      }
      const stable = stableStamp(before);
      // Pin both file and length. An unlocked poll can finish at the original
      // EOF even while a different process is continuously appending. It must
      // never associate this prefix with the stamp of the larger file.
      const handle = await open(path, 'r');
      let bytes, grew;
      try {
        const opened = await handle.stat(big);
        if (!sameFile(before, opened) || opened.size < before.size) continue;
        // Preserve readFile's upper bound before allocating an untrusted size.
        if (before.size > 0x7fffffffn) throw corrupt();
        bytes = Buffer.allocUnsafe(Number(before.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== bytes.length) continue;
        const after = await stat(path, big);
        grew = observing && sameFile(before, after) && after.size > before.size;
        if (!grew && !sameStamp(before, after)) continue;
      } finally { await handle.close(); }
      const validBytes = bytes.lastIndexOf(10) + 1;
      if (!validBytes) throw fault('STORE_CORRUPT', 'Job journal has no complete record; execution is blocked.');
      // Growth alone proves nothing: another process could rewrite the prefix
      // AND append. Check every committed byte before trusting the old parse.
      let prefix;
      if (cached && validBytes >= cached.validBytes && sameFile(cached.stamp, before)) {
        const hash = createHash('sha256').update(bytes.subarray(0, cached.validBytes));
        if (hash.digest().equals(cached.digest.copy().digest())) prefix = cached;
      }
      const suffix = bytes.subarray(prefix?.validBytes ?? 0, validBytes);
      const delta = parseRecords(id, suffix, prefix);
      const digest = (prefix?.digest.copy() ?? createHash('sha256')).update(suffix);
      // Historical scans should not populate the body cache. Keep incremental
      // parsing for live writers and journals already used for event replay.
      const retain = !summary || !!cached || !terminal(delta.job.state);
      return remember(id, prefix, delta, digest, validBytes, before, stable && !grew, retain);
    }
    throw changed();
  }
  async function read(id, { afterSeq = 0, limit, includeGaps = false, summary = false } = {}) {
    return access(id, async path => {
      const cached = summary && catalog.get(id);
      const firstStamp = cached && await stat(path, big);
      if (cached && sameStamp(cached.stamp, firstStamp)) return structuredClone(cached.value);
      if (cached) dropSummary(id);
      const { job, result, events, gapEvents, tail, validBytes, stable, stamp } = await load(id, path, { observing: true, firstStamp, summary });
      if (summary) {
        const value = { job, eventCount: events.length, tail, validBytes,
          evidence: snapshotEvidence({ job, result, events: gapEvents, tail }) };
        if (stable && catalog.size < 16384) {
          const bytes = Buffer.byteLength(JSON.stringify(value));
          if (catalogBytes + bytes <= 16 * 1024 * 1024) {
            catalog.set(id, { stamp, bytes, value: structuredClone(value) });
            catalogBytes += bytes;
          }
        }
        return structuredClone(value);
      }
      const page = events.slice(afterSeq, limit === undefined ? undefined : afterSeq + limit);
      return structuredClone({ job, result: safeResult(result, job), events: page, eventCount: events.length, tail, validBytes, ...(includeGaps ? { gapEvents } : {}) });
    });
  }
  async function append(id, { job, events = [], result }, initial = false) {
    if (readOnly) throw fault('READ_ONLY', 'Reader cannot append to a journal.');
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, ...(job ? { job } : {}), events, ...(result ? { result } : {}) }) + '\n');
    return access(id, async path => {
      if (initial) {
        // Prepare then publish: discovery never sees a half-written first record.
        parseRecords(id, bytes);
        const temp = join(jobsDir, `${id}.${randomUUID()}.tmp`);
        const handle = await open(temp, 'wx', 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        await rename(temp, path);
        forget(id); // first observation must validate the published file
        return;
      }
      const prefix = await load(id, path);
      if (prefix.tail) throw corrupt();
      const delta = parseRecords(id, bytes, prefix);
      const validBytes = prefix.validBytes + bytes.length;
      // Only our own fsynced append, under transaction(), can extend the cache
      // without reading the prefix. Never recreate a missing file with O_CREAT.
      const handle = await open(path, constants.O_WRONLY | constants.O_APPEND);
      let stamp;
      try {
        if (!sameStamp(prefix.stamp, await handle.stat(big))) throw changed();
        await handle.writeFile(bytes); await handle.sync();
        stamp = await handle.stat(big);
        if (!sameFile(prefix.stamp, stamp) || stamp.size !== BigInt(validBytes)) throw changed();
      } finally { await handle.close(); }
      const stable = stableStamp(stamp);
      if (!sameStamp(stamp, await stat(path, big))) throw changed();
      remember(id, prefix, delta, prefix.digest.copy().update(bytes), validBytes, stamp, stable);
    });
  }
  async function repairTail(id, validBytes) {
    if (readOnly) throw fault('READ_ONLY', 'Reader cannot repair a journal.');
    return access(id, async path => {
      const current = await load(id, path);
      if (!current.tail || current.validBytes !== validBytes) throw changed();
      const handle = await open(path, 'r+');
      try {
        if (!sameStamp(current.stamp, await handle.stat(big))) throw changed();
        await handle.truncate(validBytes);
      } finally { await handle.close(); }
      forget(id);
    });
  }
  return { transaction, ids, read, append, repairTail, assertNoControl, reserveControl, releaseControl };
}
