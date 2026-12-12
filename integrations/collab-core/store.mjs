import { mkdir, open, readFile, readdir, rename, unlink, truncate, lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { validConfigurationFailureDetails } from './projection.mjs';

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
  if (record.job) {
    const j = record.job;
    if (!keysOnly(j, ['schemaVersion', 'jobId', 'channelId', 'requestId', 'backend', 'cwd', 'session', 'state', 'version', 'createdAt', 'updatedAt', 'observationGap', 'owner', 'payloadHash', 'sourceBackend', 'transport', 'metadataOnly']) || j.schemaVersion !== 1 || !states.has(j.state) || !['codex', 'antigravity', 'dsh'].includes(j.backend) || (j.sourceBackend !== undefined && !['codex', 'antigravity', 'dsh'].includes(j.sourceBackend)) || (j.transport !== undefined && !['acp', 'desktop-bridge'].includes(j.transport)) || !Number.isSafeInteger(j.version) || j.version < 1 || !keysOnly(j.owner, ['pid', 'host', 'token']) || !/^[a-f0-9]{64}$/.test(j.payloadHash)) return false;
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
    } else if (['tool.started', 'tool.updated', 'tool.completed', 'tool.failed'].includes(e.kind)) allowed = ['status', 'toolKind', 'exitCode'];
    else if (['request.accepted', 'job.running', 'job.cancelling', 'job.completed', 'job.failed', 'job.cancelled', 'job.unknown', 'job.state'].includes(e.kind)) {
      allowed = ['state', 'version'];
      if (!states.has(e.payload?.state)) return false;
    } else if (e.kind === 'observation.gap') allowed = ['reason', 'code', 'droppedEvents', 'deliveryUncertain'];
    else return false;
    if (!keysOnly(e.payload, allowed)) return false;
    if (Object.values(e.payload).some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value))) return false;
  }
  if (record.result) {
    const r = record.result;
    if (!keysOnly(r, ['answer', 'limitations', 'warnings', 'error', 'eventGap', 'truncated']) || typeof r.answer !== 'string' || !Array.isArray(r.limitations) || !r.limitations.every(v => typeof v === 'string')) return false;
    if (r.truncated !== undefined && typeof r.truncated !== 'boolean') return false;
    if (r.warnings && (!Array.isArray(r.warnings) || !r.warnings.every(v => typeof v === 'string'))) return false;
    if (r.error && (!keysOnly(r.error, ['code', 'message', 'details']) || typeof r.error.code !== 'string' || typeof r.error.message !== 'string' || (r.error.details !== undefined && !validConfigurationFailureDetails(r.error.details)))) return false;
    if (r.eventGap && (!keysOnly(r.eventGap, ['code', 'droppedEvents', 'deliveryUncertain']) || typeof r.eventGap.code !== 'string' || r.eventGap.deliveryUncertain !== true || (r.eventGap.droppedEvents !== null && !Number.isSafeInteger(r.eventGap.droppedEvents)))) return false;
  }
  return true;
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
    try { names = await readdir(jobsDir); } catch (e) { if (readOnly && e.code === 'ENOENT') return []; throw e; }
    return names.filter(x => /^job-[0-9a-f-]{36}\.jsonl$/.test(x)).map(x => x.slice(0, -6));
  }
  async function read(id) {
    let bytes;
    try { bytes = await readFile(jobPath(id)); } catch (e) { if (e.code === 'ENOENT') throw fault('JOB_NOT_FOUND', 'Job not found.'); throw e; }
    const newline = bytes.lastIndexOf(10);
    if (newline < 0) throw fault('STORE_CORRUPT', 'Job journal has no complete record; execution is blocked.');
    const tail = newline + 1 < bytes.length;
    const lines = bytes.subarray(0, newline + 1).toString('utf8').trimEnd().split('\n');
    let job, result = null;
    const events = [];
    try {
      for (const line of lines) {
        const record = JSON.parse(line);
        if (!validRecord(record)) throw new Error();
        if (record.job) job = record.job;
        if (record.result) result = record.result;
        events.push(...record.events);
      }
      if (job?.jobId !== id || !events.every((e, i) => e.seq === i + 1 && e.jobId === id && e.channelId === job.channelId && e.requestId === job.requestId)) throw new Error();
    } catch { throw fault('STORE_CORRUPT', 'Invalid complete journal record; execution is blocked.'); }
    return { job, result, events, tail, validBytes: newline + 1 };
  }
  async function append(id, { job, events = [], result }, initial = false) {
    const record = JSON.stringify({ schemaVersion: 1, ...(job ? { job } : {}), events, ...(result ? { result } : {}) }) + '\n';
    if (initial) {
      // Prepare then publish: discovery never sees a half-written first record.
      const temp = join(jobsDir, `${id}.${randomUUID()}.tmp`);
      const handle = await open(temp, 'wx', 0o600);
      try { await handle.writeFile(record); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, jobPath(id));
    } else {
      const handle = await open(jobPath(id), 'a', 0o600);
      try { await handle.writeFile(record); await handle.sync(); } finally { await handle.close(); }
    }
  }
  async function repairTail(id, validBytes) { await truncate(jobPath(id), validBytes); }
  return { transaction, ids, read, append, repairTail, assertNoControl, reserveControl, releaseControl };
}
