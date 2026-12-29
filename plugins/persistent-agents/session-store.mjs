import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { redactText } from '../../integrations/collab-core/stream-redaction.mjs';

const error = code => Object.assign(new Error(code), { code });
const canonical = cwd => process.platform === 'win32' ? resolve(cwd).toLowerCase() : resolve(cwd);
const states = ['reserved', 'pending', 'prompting', 'idle', 'closed', 'unknown'];
const reasons = ['CLEANUP_FAILED', 'CLEANUP_TIMEOUT', 'EXIT_UNCONFIRMED', 'TURN_INCOMPLETE', 'OUTCOME_UNKNOWN'];
const safeReason = reason => typeof reason === 'string' && reasons.includes(reason.toUpperCase()) ? reason : 'OUTCOME_UNKNOWN';
const secretKey = /(?:api[_-]?key|token|password|passwd|secret|authorization|cookie|bearer)$/i;
const nestedFields = new Set(['model', 'reasoningEffort', 'requestId', 'stopReason', 'exitConfirmed',
  'finishedAt', 'id', 'name', 'category', 'type', 'currentValue', 'options', 'value', 'description', 'group',
  'role', 'timestamp', 'textPreview']);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function defaultSessionRoot(home = homedir()) {
  return join(home, '.dsh-collab', 'acp-v1');
}
export function scopeKey({ backend, cwd, session }) {
  return createHash('sha256').update(JSON.stringify([backend, canonical(cwd), session])).digest('hex');
}

function validate(r, scope) {
  if (r?.schema !== 1 || !nonempty(r.recordId) || !states.includes(r.state) ||
      !['codex', 'antigravity'].includes(r.backend) || r.backend !== scope.backend ||
      !nonempty(r.name) || r.name !== scope.session || !nonempty(r.cwd) || canonical(r.cwd) !== scope.cwd ||
      (r.history !== undefined && (!Array.isArray(r.history) ||
        r.history.some(h => typeof h?.role !== 'string' || typeof h.textPreview !== 'string'))))
    throw error('SESSION_CORRUPT');
  return r;
}

// Project public fields only. Never serialize a transport frame or error details.
function encode(record, scope) {
  const { schema, recordId, backend, name, state, launcher, nativeSessionId, agentSessionId,
    selection, configOptions, lastTurn, createdAt, updatedAt, quarantineReason, history = [] } = validate(record, scope);
  if (launcher?.some(arg => typeof arg !== 'string' || (arg.startsWith('-') && secretKey.test(arg))) ||
      configOptions?.some(option => secretKey.test(option?.id))) throw error('SESSION_UNSAFE');
  const data = { schema, recordId, backend, cwd: scope.cwd, name, state, launcher, nativeSessionId,
    agentSessionId, selection, configOptions, lastTurn, createdAt, updatedAt,
    quarantineReason: quarantineReason === undefined ? undefined : safeReason(quarantineReason) };
  data.history = history.filter(h => ['user', 'assistant'].includes(h.role))
    .slice(-100).map(({ role, timestamp, textPreview }) => ({ role, timestamp, textPreview }));
  return JSON.stringify(data, function (key, value) {
    if (key && this !== data && !Array.isArray(this) && !nestedFields.has(key)) return undefined;
    if (typeof value !== 'string') return value;
    const safe = redactText(value);
    if (key === 'textPreview') return safe.slice(0, 4000);
    if (safe !== value) throw error('SESSION_UNSAFE');
    return value;
  });
}

async function read(path, scope, expected) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT' && expected === undefined) return null; throw e; }
  if (expected !== undefined && raw !== expected) throw error('SESSION_CORRUPT');
  let record;
  try { record = JSON.parse(raw); } catch { throw error('SESSION_CORRUPT'); }
  return validate(record, scope);
}

async function write(file, text) {
  try { await file.writeFile(text); await file.sync(); }
  finally { await file.close(); }
}

function owns(path, token) {
  try { return JSON.parse(readFileSync(path, 'utf8'))?.token === token; }
  catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return false; throw e; }
}

async function acquire(path, { waitMs = 0, pollMs = 25, signal }) {
  const deadline = performance.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    try { return await open(path, 'wx', 0o600); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    const left = deadline - performance.now();
    if (!(left > 0)) throw error('SESSION_BUSY');
    await sleep(Math.min(left, pollMs), undefined, { signal });
    if (performance.now() >= deadline) throw error('SESSION_BUSY');
  }
}

export function createSessionStore({ root = defaultSessionRoot() } = {}) {
  const directory = scope => join(root, scopeKey(scope));
  async function isLocked(scope) {
    try { await lstat(join(directory(scope), 'turn.lock')); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  async function readSnapshot(scope) {
    const record = await read(join(directory(scope), 'session.json'), { ...scope, cwd: canonical(scope.cwd) });
    return record && { ...record, locked: await isLocked(scope) };
  }
  async function withLock(scope, fn, options = {}) {
    scope = { ...scope, cwd: canonical(scope.cwd) };
    const dir = directory(scope), token = randomUUID();
    const lock = join(dir, 'turn.lock'), path = join(dir, 'session.json'), tmp = join(dir, `session.${token}.tmp`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = await acquire(lock, options);
    let released = false;
    function check() {
      if (released || !owns(lock, token)) throw error('SESSION_LOCK_LOST');
    }
    async function commit(record) {
      check();
      const text = encode(record, scope);
      const temp = await open(tmp, 'wx', 0o600);
      try {
        await write(temp, text);
        // No yield between the final ownership check and publication.
        check();
        renameSync(tmp, path);
      } catch (e) {
        await unlink(tmp);
        throw e;
      }
      return read(path, scope, text);
    }
    const load = () => read(path, scope);
    async function quarantine(reason, details) {
      check();
      const current = await load();
      const now = new Date().toISOString();
      const base = current ?? { schema: 1, recordId: randomUUID(), backend: scope.backend,
        cwd: scope.cwd, name: scope.session, createdAt: now };
      return commit({ ...base, state: 'unknown', quarantineReason: safeReason(reason), updatedAt: now });
    }
    try { await write(file, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })); }
    catch (err) { await unlink(lock).catch(() => {}); throw err; }
    try {
      options.signal?.throwIfAborted();
      return await fn({ read: load, commit, verify: load, quarantine });
    } finally {
      released = true;
      if (owns(lock, token)) unlinkSync(lock);
    }
  }
  return { withLock, readSnapshot, isLocked };
}
