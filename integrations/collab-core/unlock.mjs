import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { alive, createStore, fault, terminal } from './store.mjs';

export const defaultCollabRoot = () => process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1');
export const defaultDshSessionsRoot = () => process.env.DSH_ACP_STATE_ROOT ?? join(homedir(), '.dsh', 'collaboration', 'acp-sessions');
const blocked = new Set(['running', 'unknown', 'creating', 'configuring', 'configuration_failed']);
const changed = () => fault('TARGET_CHANGED', 'Target changed during recovery. Inspect again.');
const text = value => typeof value === 'string' ? value : null;

async function names(root) {
  if (!isAbsolute(root)) throw fault('INVALID_ROOT', 'Absolute local state directory required.');
  try { return await readdir(root); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function stamp(path) {
  const st = await lstat(path, { bigint: true });
  if (!st.isFile()) throw changed();
  return [st.dev, st.ino, st.birthtimeNs, st.size, st.mtimeNs].join('/');
}

function parse(bytes) {
  try { return JSON.parse(bytes); } catch { return null; }
}

// Admission publishes the first record atomically. A later corrupt line cannot
// transfer its lease. Without a readable admission, never infer owner death.
async function damagedJob(filePath, jobId, isAlive) {
  // Allow JSON escaping of a 1 MiB prompt plus the admission envelope.
  const maxAdmissionBytes = (6 + 1) * 1024 * 1024;
  let line = '', first;
  for await (const chunk of createReadStream(filePath, { encoding: 'utf8', end: maxAdmissionBytes - 1 })) {
    const end = chunk.indexOf('\n');
    if (end >= 0) { first = parse(line + chunk.slice(0, end))?.job; break; }
    line += chunk;
  }
  const job = first?.jobId === jobId && first.state === 'accepted' ? first : null;
  return { kind: 'collab-job', jobId, filePath, state: 'corrupt', blockingReason: 'corrupt',
    channelId: text(job?.channelId), backend: text(job?.backend), cwd: text(job?.cwd), session: text(job?.session),
    ownerAlive: !job?.owner || await isAlive(job.owner) !== false };
}

async function scan({ collabRoot, dshSessionsRoot, isAlive = alive }) {
  const items = [], stamps = new Map();
  const remember = async path => stamps.set(path, await stamp(path));
  async function lock(filePath) {
    let owner;
    try {
      await remember(filePath);
      owner = parse(await readFile(filePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      stamps.delete(filePath);
      return null;
    }
    const pid = Number.isSafeInteger(owner?.pid) ? owner.pid : null;
    const host = text(owner?.host);
    return { filePath, host, pid, ownerAlive: !host || !pid || await isAlive({ host, pid }) !== false };
  }

  const files = await names(collabRoot);
  if (files.includes('transaction.lock')) {
    const owner = await lock(join(collabRoot, 'transaction.lock'));
    if (owner) items.push({ kind: 'store-lock', ...owner });
  }
  for (const file of files.filter(name => /^ch-[a-f0-9]{64}\.control$/.test(name))) {
    const owner = await lock(join(collabRoot, file));
    if (owner) items.push({ kind: 'collab-control', channelId: file.slice(0, -8), ...owner });
  }
  const store = createStore(collabRoot, { readOnly: true });
  for (const jobId of await store.ids()) {
    const filePath = join(collabRoot, 'jobs', jobId + '.jsonl');
    await remember(filePath);
    let snapshot;
    try { snapshot = await store.read(jobId, { summary: true }); }
    catch (error) {
      if (error.code !== 'STORE_CORRUPT') throw error;
      items.push(await damagedJob(filePath, jobId, isAlive));
      continue;
    }
    const { job, tail } = snapshot;
    const { state, channelId, backend, cwd, session } = job;
    if (!tail && terminal(state) && state !== 'unknown') continue;
    const ownerAlive = await isAlive(job.owner) !== false;
    const blockingReason = tail ? 'incomplete-tail' : state === 'unknown' ? 'unknown' : ownerAlive ? 'active' : 'dead-owner';
    items.push({ kind: 'collab-job', jobId, channelId, backend, cwd, session, state, ownerAlive, blockingReason, filePath });
  }

  const sessions = new Set(await names(dshSessionsRoot));
  const keys = new Set([...sessions].filter(name => /^[a-f0-9]{64}\.(json|lock)$/i.test(name)).map(name => name.slice(0, 64)));
  for (const key of keys) {
    const lockPath = join(dshSessionsRoot, key + '.lock');
    const owner = sessions.has(key + '.lock') ? await lock(lockPath) : null;
    if (sessions.has(key + '.json')) {
      const filePath = join(dshSessionsRoot, key + '.json');
      await remember(filePath);
      const record = parse(await readFile(filePath, 'utf8'));
      if (blocked.has(record?.state)) {
        const { cwd, session, namespace } = record.identity ?? record;
        items.push({ kind: 'dsh-session', key, filePath, lockPath, lockExists: !!owner, ownerAlive: owner?.ownerAlive ?? false,
          backend: 'dsh', cwd: text(cwd), session: text(session), namespace: text(namespace), state: record.state });
        continue;
      }
    }
    // A leftover lock never justifies archiving a healthy session.
    if (owner) items.push({ kind: 'dsh-lock', key, ...owner });
  }
  return { items, stamps };
}

export async function inspectBlockedChannels({ collabRoot = defaultCollabRoot(), dshSessionsRoot = defaultDshSessionsRoot(), isAlive } = {}) {
  return (await scan({ collabRoot, dshSessionsRoot, isAlive })).items;
}

function normalize(path) {
  return process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
}

function matches(item, s) {
  if (s.allDead === true) return item.ownerAlive === false;
  if (s.includeStoreLock === true) return item.kind === 'store-lock';
  if (s.jobId) return item.jobId === s.jobId;
  if (s.channelId) return item.channelId === s.channelId;
  if (s.dshKey) return item.key === s.dshKey;
  return s.session && item.session === s.session && (!s.backend || s.backend === item.backend) &&
    (!s.cwd || (item.cwd && normalize(item.cwd) === normalize(s.cwd)));
}

// A second hard link prevents owner-lock.mjs from reclaiming this generation
// while we move the session. Never rename a successor observed at the same path.
async function claimDead(path, expected, action) {
  const claim = path + '.unlock-' + randomUUID();
  await link(path, claim);
  try {
    if (await stamp(claim) !== expected || await stamp(path) !== expected || (await lstat(path)).nlink !== 2) throw changed();
    await action();
  } finally { await unlink(claim); }
}

// Use wx directly: recovery must never trigger automatic stale-lock cleanup.
async function exclusive(path, code, action) {
  let handle;
  try { handle = await open(path, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw fault(code, 'Lock held. Inspect again.');
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ host: hostname(), pid: process.pid, token: randomUUID() }));
    await action();
  } finally { await handle.close(); await unlink(path); }
}

export async function unlockBlockedItems({ collabRoot = defaultCollabRoot(), dshSessionsRoot = defaultDshSessionsRoot(),
  selector = {}, dryRun = true, isAlive }) {
  const { items, stamps } = await scan({ collabRoot, dshSessionsRoot, isAlive });
  const selected = items.filter(item => matches(item, selector));
  const planned = selected.filter(item => !item.ownerAlive);
  const skippedLive = selected.filter(item => item.ownerAlive);
  const result = { ok: true, dryRun, planned, skippedLive, archived: [] };
  const fail = code => ({ ...result, ok: false, code });
  if (!planned.length && skippedLive.length) return fail('OWNER_STILL_ALIVE');
  if (dryRun !== false || !planned.length) return result;

  const storeLock = items.find(item => item.kind === 'store-lock');
  const jobs = planned.filter(item => item.kind.startsWith('collab-'));
  if (jobs.length && storeLock && !planned.includes(storeLock)) return fail('STORE_LOCKED');

  const timestamp = new Date().toISOString();
  const batch = timestamp.replace(/[:.]/g, '-') + '-' + randomUUID();
  async function archive(item, root) {
    const paths = item.lockExists ? [item.filePath, item.lockPath] : [item.filePath];
    const destinations = paths.map(path => join(root, 'archived-unknown', batch, relative(root, path)));
    await mkdir(dirname(destinations[0]), { recursive: true, mode: 0o700 });
    const audit = await open(join(root, 'unlock-audit.jsonl'), 'a', 0o600);
    try {
      for (const path of paths) if (await stamp(path) !== stamps.get(path)) throw changed();
      const { kind, jobId, channelId, key, backend, cwd, session, state } = item;
      for (const [i, path] of paths.entries()) {
        const archivedTo = destinations[i];
        await rename(path, archivedTo);
        const entry = { timestamp, kind, id: jobId ?? channelId ?? key ?? 'transaction.lock', channelId, key,
          backend, cwd, session, previousState: state ?? 'locked', archivedTo };
        await audit.writeFile(JSON.stringify(entry) + '\n');
        result.archived.push(entry);
      }
      await audit.sync();
    } finally { await audit.close(); }
  }

  try {
    if (storeLock && planned.includes(storeLock)) {
      await claimDead(storeLock.filePath, stamps.get(storeLock.filePath), () => archive(storeLock, collabRoot));
    }
    if (jobs.length) {
      await exclusive(join(collabRoot, 'transaction.lock'), 'STORE_LOCKED', async () => {
        for (const item of jobs) await archive(item, collabRoot);
      });
    }
    for (const item of planned.filter(item => item.kind.startsWith('dsh-'))) {
      const path = item.lockPath ?? item.filePath;
      const move = () => archive(item, dshSessionsRoot);
      if (stamps.has(path)) await claimDead(path, stamps.get(path), move);
      else await exclusive(path, 'OWNER_STILL_ALIVE', move);
    }
  } catch (error) {
    return fail(error.code ?? 'ARCHIVE_FAILED');
  }
  return result;
}
