import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireOwnerLock } from '../collab-core/owner-lock.mjs';

const windows = process.platform === 'win32';
const backends = ['dsh', 'codex', 'antigravity'];
const minutes = { review: 7 * 1440, develop: 1440, full: 60 };
const limit = 1024 * 1024;
const big = { bigint: true };
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_INPUT' });
const unsafe = () => Object.assign(new Error('Project authorization state is missing, unsafe or damaged. Reconcile it locally before retrying.'), { code: 'PROJECT_GRANTS_INVALID' });
const normalize = path => windows ? resolve(path).toLowerCase() : resolve(path);
const contains = (parent, path) => parent === path || path.startsWith(parent + sep);
const validDirection = (from, to) => backends.includes(from) && backends.includes(to) && from !== to;
const allowed = ({ sourceBackend, backend, scope }) => validDirection(sourceBackend, backend) &&
  (scope === 'review' || scope === 'develop' || scope === 'full');
const sameRoute = (a, b) => a.cwd === b.cwd && a.sourceBackend === b.sourceBackend && a.backend === b.backend;
const sameGrant = (a, b) => sameRoute(a, b) && a.scope === b.scope;
const identity = st => `${st.dev}:${st.ino}:${st.birthtimeNs}`;
const home = () => normalize(userInfo().homedir); // OS account, not the project or a caller's HOME override.
const direct = input => input?.sourceBackend !== 'dsh' && input?.backend !== 'dsh';
const defaultRoot = external => external ? join(home(), '.acpx', 'project-access') : join(home(), '.dsh', 'collaboration', 'project-access');
const operatorPolicy = () => process.env.DSH_ACP_CONFIG ?? join(home(), '.dsh', 'collaboration', 'acp-policy.json');

async function operatorDefaults(input, options) {
  if (options.standalone || options.disableDefaultDevelop === true) return undefined;
  const path = options.root === undefined ? operatorPolicy() : options.policyPath;
  if (path === undefined) return undefined;
  if (!isAbsolute(path)) throw unsafe();
  try {
    const st = await lstat(path, big);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) throw unsafe();
    const text = await readFile(path, 'utf8');
    const policy = JSON.parse(text);
    const defaultAccess = policy.collaboration?.defaultAccess;
    const validAccess = defaultAccess === 'develop' || defaultAccess === 'full';
    if (policy.schemaVersion !== 2 || policy.approved !== true ||
        policy.workspacePolicy?.mode !== 'explicit-cwd' ||
        !['workspace-write', 'danger-full-access'].includes(policy.defaultPermissionMode) ||
        !validAccess || policy.collaboration?.mutualDispatch !== true) return undefined;
    if (defaultAccess === 'full' && (!Array.isArray(policy.permissionModes) || !policy.permissionModes.includes('danger-full-access'))) return undefined;
    const cwd = normalize(input.cwd);
    const directory = await project(input, options.root ?? defaultRoot());
    if (directory.cwd !== cwd) throw unsafe();
    const generation = [directory.cwd, directory.directoryId, 'operator-default', createHash('sha256').update(text).digest('hex')];
    return {
      develop: generation,
      full: defaultAccess === 'full' ? generation : undefined,
      unsandboxedDevelop: defaultAccess === 'full' && policy.collaboration?.unsandboxedDevelop === true,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    if (error?.code === 'PROJECT_GRANTS_INVALID') throw error;
    throw unsafe();
  }
}

function absolute(path) {
  if (typeof path !== 'string' || path.length > 4096 || path !== path.trim() || !isAbsolute(path) ||
      /[\x00-\x1f\x7f*?\u202a-\u202e\u2066-\u2069]/u.test(path) || path.split(/[\\/]/).includes('..') ||
      (windows && (!/^[A-Za-z]:[\\/]/.test(path) || /[:<>"|]/.test(path.slice(2)) || path.slice(3).split(/[\\/]/).some(p => p !== '.' && /[. ]$/.test(p))))) {
    throw invalid('Use an explicit absolute local directory, without wildcards, traversal or device paths.');
  }
  return resolve(path);
}

function storage(options, external) {
  const root = absolute(options.root ?? defaultRoot(external));
  if (dirname(root) === root || contains(normalize(root), home())) throw unsafe();
  return { root, path: join(root, 'grants.json') };
}

function projectPath(value, root) {
  const path = absolute(value), cwd = normalize(path), store = normalize(root);
  if (dirname(dirname(cwd)) === dirname(cwd) || contains(cwd, home()) || cwd === normalize(tmpdir()) ||
      contains(store, cwd) || contains(cwd, store)) throw invalid('Choose one project, not a root, home, temporary or authorization directory.');
  return path;
}

// Inspect ancestors too: checking just the final lstat misses a junction further up.
// A created directory must be checked in the same way as a pre-existing one.
async function directory(path, create = false) {
  let current = parse(path).root, stat;
  for (const segment of path.slice(current.length).split(sep)) {
    current = join(current, segment);
    try { stat = await lstat(current, big); }
    catch (e) {
      if (e.code !== 'ENOENT' || !create) throw e;
      try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = await lstat(current, big);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafe();
  }
  const canonical = normalize(await realpath(path));
  if (!stat.ino || canonical !== normalize(path) || identity(await lstat(canonical, big)) !== identity(stat)) throw unsafe();
  return stat;
}

async function project(input, root) {
  const { sourceBackend, backend } = input ?? {};
  if (!validDirection(sourceBackend, backend)) throw invalid('Select two different backends: dsh, codex or antigravity.');
  const path = projectPath(input.cwd, root);
  try {
    const stat = await directory(path);
    return { cwd: normalize(path), sourceBackend, backend, directoryId: identity(stat) };
  } catch { throw invalid('The project must be an existing local directory without symlinks or junctions.'); }
}

// A private account is the trust boundary. This digest detects accidental damage,
// not fabrication by arbitrary code already running as that OS account.
function encode(records) {
  const sha256 = createHash('sha256').update(JSON.stringify(records)).digest('hex');
  return Buffer.from(JSON.stringify({ schemaVersion: 1, records, sha256 }) + '\n');
}

function decode(bytes, root) {
  const { records } = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(records) || !records.length || !bytes.equals(encode(records))) throw unsafe();
  const seen = new Set();
  for (const row of records) {
    if (!row || !allowed(row) || Object.keys(row).some(k => !['cwd', 'sourceBackend', 'backend', 'directoryId', 'scope', 'issuedAt', 'expiresAt', 'revoked'].includes(k)) ||
        normalize(projectPath(row.cwd, root)) !== row.cwd || typeof row.directoryId !== 'string' || !/^\d+:[1-9]\d*:\d+$/.test(row.directoryId) ||
        !Number.isSafeInteger(row.issuedAt) || row.issuedAt <= 0 || !Number.isSafeInteger(row.expiresAt) || row.expiresAt > 8640000000000000 ||
        row.expiresAt < row.issuedAt || (row.expiresAt === row.issuedAt && !row.revoked) || row.expiresAt - row.issuedAt > minutes[row.scope] * 60000 || typeof row.revoked !== 'boolean') throw unsafe();
    const key = JSON.stringify([row.cwd, row.sourceBackend, row.backend, row.scope]);
    if (seen.has(key)) throw unsafe();
    seen.add(key);
  }
  return records;
}

function verifyOwner(stat) {
  if (!windows && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n))) throw unsafe();
}

async function readLedger(store) {
  const { root, path } = store;
  try {
    let dir;
    try { dir = await directory(root); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    verifyOwner(dir);
    // The dedicated directory is created only on first grant. An existing but
    // empty store must not turn managed projects back into legacy projects.
    const before = await lstat(path, big);
    verifyOwner(before);
    if (!before.isFile() || before.nlink !== 1n || before.size > limit || !before.ino) throw unsafe();
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat(big);
      if (identity(opened) !== identity(before) || opened.size !== before.size) throw unsafe();
      const bytes = Buffer.alloc(Number(before.size) + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (BigInt(bytesRead) !== before.size || identity(await lstat(path, big)) !== identity(before) || identity(await directory(root)) !== identity(dir)) throw unsafe();
      return decode(bytes.subarray(0, bytesRead), root);
    } finally { await handle.close(); }
  } catch { throw unsafe(); }
}

const live = (record, now) => !record.revoked && record.issuedAt <= now && now < record.expiresAt;

/** Read-only. options.root is an absolute, private, dedicated directory for
 * isolated tests only. Never populate options or the direction from tool args. */
export async function projectAccess(input, options = {}) {
  return (await readAccess(input, options)).access;
}

export const standaloneAccess = input => projectAccess(input, { standalone: true });

// Internal health-cache salt, never part of a tool response. A revoked and
// later reissued grant must not inherit the previous successful probe.
export async function developmentIdentity(input, options = {}) {
  const { access, generation } = await readAccess(input, options);
  if (!access.develop || !generation) throw Object.assign(new Error('Development access required.'), { code: 'PROJECT_ACCESS_DENIED' });
  return generation;
}

async function readAccess(input, options) {
  if (options.standalone && !direct(input)) throw invalid('Standalone access requires Codex and Antigravity.');
  const store = storage(options, options.standalone);
  const id = await project(input, store.root);
  const rows = (await readLedger(store)).filter(row => sameRoute(id, row));
  // An explicit project decision owns this direction until an operator re-grants it.
  const hasDevelopRow = rows.some(row => row.scope === 'develop');
  const hasFullRow = rows.some(row => row.scope === 'full');
  const defaults = hasDevelopRow && hasFullRow ? undefined : await operatorDefaults(input, options);
  const defaultGeneration = hasDevelopRow ? undefined : defaults?.develop;
  const defaultFull = hasFullRow ? undefined : defaults?.full;
  const access = { cwd: id.cwd, review: false, develop: !!defaultGeneration, full: !!defaultFull, managed: rows.length > 0 || !!defaultGeneration || !!defaultFull };
  if ((await project(id, store.root)).directoryId !== id.directoryId) throw unsafe();
  const now = Date.now();
  let generation = defaultGeneration;
  for (const row of rows) if (row.directoryId === id.directoryId && live(row, now)) {
    access[row.scope] = true;
    if (row.scope === 'develop') generation = [id.cwd, id.directoryId, row.issuedAt, row.expiresAt];
  }
  if (defaults?.unsandboxedDevelop && access.develop && access.full) access.unsandboxedDevelop = true;
  return { access, generation };
}

async function lockWriter(path) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try { return await acquireOwnerLock(path); }
    catch (error) {
      if (Date.now() >= deadline || (error.code !== 'EEXIST' && !(windows && error.code === 'EPERM'))) throw unsafe();
      await delay(20);
    }
  }
}

async function replace(store, rows) {
  const data = encode(rows);
  if (data.length > limit) throw unsafe();
  decode(data, store.root); // Never publish a ledger this runtime could not read.
  const dir = await directory(store.root, true);
  verifyOwner(dir);
  const tmp = join(store.root, `.grants-${randomUUID()}.tmp`);
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try { await handle.writeFile(data); await handle.sync(); }
    finally { await handle.close(); }
    if (identity(await directory(store.root)) !== identity(dir)) throw unsafe();
    await rename(tmp, store.path);
  } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}

// Local operator CLI only. Not a tool, RPC method, or part of MCP input schemas.
// Confirmation is deliberately outside the lock; re-check the approved entity
// and read the latest ledger under the interprocess lock before replacing it.
export async function operatorProjectAccess(action, input, confirm, options = {}) {
  if (options.standalone && action !== 'list' && !direct(input)) throw invalid('Standalone access requires Codex and Antigravity.');
  const store = storage(options, options.standalone);
  if (action === 'list') {
    const rows = await readLedger(store);
    const result = [];
    for (const row of rows) {
      if (options.standalone && !direct(row)) continue;
      const { cwd, sourceBackend, backend, scope, issuedAt, expiresAt } = row;
      let status = row.revoked ? 'revoked' : live(row, Date.now()) ? 'active' : 'expired';
      if (status === 'active') {
        const current = await project(row, store.root).catch(() => null);
        if (row.directoryId !== current?.directoryId) status = 'directory-changed';
      }
      result.push({ cwd, sourceBackend, backend, scope, issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(), status });
    }
    return result;
  }
  if (!['grant', 'revoke'].includes(action) || !input || !allowed(input)) throw invalid('Invalid project-access command, direction or scope.');
  if ([defaultRoot(false), defaultRoot(true)].some(root => normalize(store.root) === normalize(root))) {
    if (options.root !== undefined || !process.stdin.isTTY || !process.stdout.isTTY) throw invalid('Use a local interactive terminal. Piped approval is not accepted.');
  }
  const { scope, ttlMinutes } = input;
  const grant = action === 'grant';
  if (grant ? !Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > minutes[scope] : ttlMinutes !== undefined) throw invalid(`Only grant takes --ttl-minutes (1–${minutes[scope]}).`);
  const path = projectPath(input.cwd, store.root);
  // A removed project must still be revocable by its stored absolute pathname.
  const id = grant ? await project(input, store.root) : { cwd: normalize(path), sourceBackend: input.sourceBackend, backend: input.backend };
  const summary = { action, ...(options.standalone && { standalone:true }), cwd: id.cwd, sourceBackend: id.sourceBackend, backend: id.backend, scope, ...(grant ? { ttlMinutes } : {}) };
  if (typeof confirm !== 'function' || await confirm({ ...summary }) !== true) throw invalid('No operator confirmation; authorization was not changed.');
  const parent = dirname(store.root);
  const base = await directory(parent, true);
  if (!windows && (base.uid !== BigInt(process.getuid()) || base.mode & 0o022n)) throw unsafe();
  const lock = await lockWriter(`${store.root}.lock`);
  try {
    if (identity(await directory(parent)) !== identity(base)) throw unsafe();
    const rows = await readLedger(store);
    const index = rows.findIndex(row => sameGrant(summary, row));
    if (grant) {
      if ((await project(summary, store.root)).directoryId !== id.directoryId) throw unsafe();
      const issuedAt = Date.now();
      const row = { ...id, scope, issuedAt, expiresAt: issuedAt + ttlMinutes * 60000, revoked: false };
      if (index === -1) rows.push(row); else rows[index] = row;
    } else {
      if (index !== -1) rows[index].revoked = true;
      else {
        // A default-only permission has no ledger row to mark revoked.
        const defaults = await operatorDefaults(input, options);
        if (!((scope === 'develop' && defaults?.develop) || (scope === 'full' && defaults?.full))) throw invalid('No matching project grant to revoke.');
        const issuedAt = Date.now();
        rows.push({ ...await project(input, store.root), scope, issuedAt, expiresAt: issuedAt, revoked: true });
      }
    }
    await replace(store, rows);
    return { ...summary, expiresAt: new Date(rows.find(row => sameGrant(summary, row)).expiresAt).toISOString(), revoked: !grant };
  } finally { await lock.release(); }
}
