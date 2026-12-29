import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const win = process.platform === 'win32';
const executables = win ? ['C:\\Program Files\\Git\\ucrt64\\bin\\git.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe'] : ['/usr/bin/git'];
const denied = 'PROJECT_INSPECT_DENIED', unavailable = 'PROJECT_INSPECT_UNAVAILABLE';
const fail = code => Object.assign(new Error(code), { code });
const check = ok => { if (!ok) throw fail(denied); };
const decode = data => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
const oid = /^[0-9a-f]{40}$/;
const maybe = async file => lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });

// Never resolve '..' away. Treat both separators, NTFS streams, devices and
// short-name aliases as unsafe even when serving a project on a POSIX host.
function parts(path) {
  check(path.length <= 1024 && !/[\x00-\x1f\x7f:<>"|?*~\u202a-\u202e\u2066-\u2069]/u.test(path));
  const names = path.split(/[\\/]/);
  check(path.isWellFormed() && names.length <= 64 && names.every(n => n && n.length <= 255 && !/[ .]$/.test(n) &&
    !/^(?:\.git$|(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$))/i.test(n)));
  return names;
}

async function directory(path, stat = undefined) {
  stat ??= await lstat(path);
  check(stat.isDirectory() && !stat.isSymbolicLink() && relative(path, await realpath(path)) === '');
}

async function read(file, max) {
  const before = await lstat(file, { bigint: true });
  check(before.isFile() && before.nlink === 1n && before.size <= max);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    check(stat.isFile() && stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size && stat.nlink === 1n);
    const data = Buffer.alloc(Number(stat.size) + 1);
    const { bytesRead } = await handle.read(data);
    check(bytesRead === Number(stat.size));
    return data.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function list(cwd, path, limit) {
  const names = path === '.' ? [] : parts(path);
  let dir = cwd;
  for (const n of names) { dir = join(dir, n); await directory(dir); }
  const entries = [];
  let truncated = false, scanned = 0;
  for await (const entry of await opendir(dir)) {
    if (++scanned > 1024) { truncated = true; break; }
    if (/^\.git$/i.test(entry.name) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(entry.name) ||
        entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) continue;
    if (entries.length === limit) { truncated = true; break; }
    entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' });
  }
  return { operation: 'list', path: names.join('/') || '.', entries, truncated };
}

// Only import a checked object ID, never follow a gitfile, symbolic ref chain,
// commondir, or a reference supplied as a command-line revision by the caller.
async function head(git) {
  const value = decode(await read(join(git, 'HEAD'), 1024)).trimEnd();
  if (oid.test(value)) return { branch: null, hash: value };
  check(value.startsWith('ref: refs/heads/'));
  const ref = value.slice(5), branch = ref.slice(11);
  check(!/[\\ @\[\]^]/.test(branch) && !branch.includes('..') && !branch.startsWith('-'));
  const components = parts(ref), name = components.pop();
  let dir = git, missing = false;
  for (const component of components) {
    dir = join(dir, component);
    const stat = await maybe(dir);
    if (!stat) { missing = true; break; }
    await directory(dir, stat);
  }
  const file = join(dir, name);
  if (!missing && await maybe(file)) {
    const hash = decode(await read(file, 64)).trimEnd();
    check(oid.test(hash));
    return { branch, hash };
  }
  const packed = join(git, 'packed-refs');
  if (await maybe(packed)) {
    const row = decode(await read(packed, 2 ** 20)).split(/\r?\n/).find(line => line.slice(40) === ` ${ref}`);
    if (row) { check(oid.test(row.slice(0, 40))); return { branch, hash: row.slice(0, 40) }; }
  }
  return { branch, hash: null };
}

// Git may follow object alternates and read packs or commit graphs by name.
// Inspect only the standard two-level layout, never a linked object store.
async function checkObjects(root) {
  let left = 50000;
  async function walk(dir, depth) {
    await directory(dir);
    for await (const entry of await opendir(dir)) {
      check(--left >= 0 && !entry.isSymbolicLink());
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        check(depth === 0 && /^(?:[a-f0-9]{2}|info|pack)$/.test(entry.name));
        await walk(file, depth + 1);
      } else {
        check(entry.isFile() && !/alternates|multi-pack-index|\.promisor$/i.test(entry.name) && (await lstat(file)).nlink === 1);
      }
    }
  }
  await walk(root, 0);
}

// Reject execution and redirection settings. Ignore other preferences: only
// the validated core scalars below ever reach the isolated repository.
const unsafeConfig = key => /^(?:includeif|include|extensions|filter|submodule|protocol|uploadpack|pager|fsmonitor|hook|alternates)\./i.test(key) ||
  /^core\.(?:worktree|hookspath|fsmonitor|sshcommand|gitproxy|pager|editor|askpass|attributesfile|excludesfile|alternaterefscommand|alternates)$/i.test(key) ||
  /^(?:diff\.(?:.*\.)?(?:external|command|textconv)|interactive\.difffilter|merge\..*\.driver|remote\..*\.(?:uploadpack|receivepack|vcs|promisor)|sequence\.editor)$/i.test(key);
async function settings(git, temp, run) {
  const copy = join(temp, 'source-config');
  await writeFile(copy, await read(join(git, 'config'), 128 * 1024));
  const rows = await run(['config', '--file', copy, '--no-includes', '--null', '--list']);
  const args = [];
  for (const row of rows.split('\0').filter(Boolean)) {
    const [key, value] = row.split('\n', 2);
    if (/^core\.(?:filemode|ignorecase|symlinks|autocrlf|eol)$/.test(key)) {
      check(args.length < 32 && /^(?:true|false|input|lf|crlf|native)$/i.test(value));
      args.push('-c', `${key}=${value}`);
    } else if (key === 'core.repositoryformatversion') check(value === '0');
    else if (key === 'core.bare') check(value === 'false');
    else check(!unsafeConfig(key));
  }
  return args;
}

// Validate the index in a disposable *empty* working tree before allowing
// porcelain to stat any tracked paths. Do not recurse into submodules or links.
async function checkTracked(cwd, index) {
  const dirs = new Map();
  async function visit(dir) {
    if (!dirs.has(dir)) {
      check(dirs.size < 5000);
      const stat = await maybe(dir);
      if (stat) {
        await directory(dir, stat);
        const attr = await maybe(join(dir, '.gitattributes'));
        check(!attr || (attr.isFile() && attr.nlink === 1 && attr.size <= 1048576));
      }
      dirs.set(dir, !!stat);
    }
    return dirs.get(dir);
  }
  await visit(cwd);
  // Even if untracked, Git can consult .gitmodules during status. Refuse
  // submodule repositories rather than parsing another local configuration.
  check(!await maybe(join(cwd, '.gitmodules')));
  const rows = index.split('\0').filter(Boolean);
  check(rows.length <= 20000);
  for (const row of rows) {
    check(/^100(?:644|755) [0-9a-f]{40} 0\t/.test(row));
    const path = row.slice(row.indexOf('\t') + 1);
    check(!path.includes('\\'));
    const names = parts(path), file = names.pop();
    let dir = cwd;
    for (const name of names) {
      dir = join(dir, name);
      if (!await visit(dir)) { dir = null; break; }
    }
    if (dir) {
      const stat = await maybe(join(dir, file));
      check(!stat || (stat.isFile() && stat.nlink === 1));
    }
  }
}

async function inspectGit(cwd, operation, limit, temp, git, revision) {
  const objects = join(git, 'objects');
  for (const file of ['config.worktree', 'shallow']) check(!await maybe(join(git, file)));
  let exe;
  for (const path of executables) if ((await maybe(path))?.isFile()) { exe = path; break; }
  if (!exe) throw fail(unavailable);
  const isolated = join(temp, 'repo'), empty = join(temp, 'empty');
  for (const dir of [isolated, empty, join(isolated, 'refs'), join(isolated, 'objects')]) await mkdir(dir);
  await writeFile(join(isolated, 'HEAD'), 'ref: refs/heads/unborn\n');
  const env = {
    ...(win && { SystemRoot: 'C:\\Windows' }), HOME: temp, XDG_CONFIG_HOME: temp, LC_ALL: 'C',
    GIT_DIR: isolated, GIT_WORK_TREE: empty, GIT_CONFIG_GLOBAL: join(temp, 'none'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  };
  const options = ['--no-pager', '--no-optional-locks', '--no-lazy-fetch', '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${empty}`, '-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false'];
  const run = async args => {
    const { stdout, stderr } = await runFile(exe, [...options, ...args], { cwd: temp, env, windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' });
    if (stderr.length) throw fail(unavailable);
    return decode(stdout);
  };
  options.push(...await settings(git, temp, run));
  await checkObjects(objects);
  env.GIT_OBJECT_DIRECTORY = objects;
  if (revision.hash) await writeFile(join(isolated, 'HEAD'), revision.hash + '\n');
  if (operation === 'log') {
    const text = revision.hash ? await run(['log', '--first-parent', `--max-count=${limit + 1}`, '--format=%H %cI', 'HEAD', '--']) : '';
    const rows = text.split('\n').filter(Boolean);
    const commits = rows.slice(0, limit).map(row => {
      check(/^[0-9a-f]{40} \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(row));
      return { hash: row.slice(0, 40), date: row.slice(41) };
    });
    return { operation, firstParent: true, commits, truncated: rows.length > limit };
  }
  const index = join(git, 'index');
  if (await maybe(index)) await writeFile(join(isolated, 'index'), await read(index, 8 * 1024 * 1024));
  else if (revision.hash) throw fail(unavailable);
  await checkTracked(cwd, await run(['ls-files', '--stage', '-z', '--']));
  env.GIT_WORK_TREE = cwd;
  const text = await run(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=all', '--no-renames', '--']);
  const rows = text.split('\0').filter(Boolean);
  const files = rows.slice(0, limit).map(row => {
    check(/^[ AMDT][ AMDT] /.test(row));
    parts(row.slice(3));
    return { path: row.slice(3), index: row[0], worktree: row[1] };
  });
  const result = { operation, trackedOnly: true, renames: false, files, truncated: rows.length > limit };
  if (operation === 'diff') result.summary = { files: rows.length, staged: rows.filter(r => r[0] !== ' ').length, unstaged: rows.filter(r => r[1] !== ' ').length };
  return result;
}

/** The caller authorizes a canonical local project root. As with other Node
 * path guards this assumes no hostile same-user concurrent path replacement. */
export async function inspectProject(input) {
  try {
    if (!input || typeof input !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(input)) ||
        Object.keys(input).some(k => !['cwd','operation','path','limit'].includes(k))) throw fail('INVALID_INPUT');
    const { cwd, operation, limit = 50, path } = input;
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || !['list','head','status','diff','log'].includes(operation) ||
        !Number.isInteger(limit) || limit < 1 || limit > 100 ||
        (path !== undefined && (operation !== 'list' || typeof path !== 'string' || !path))) throw fail('INVALID_INPUT');
    check(resolve(cwd) === cwd && !(win && cwd.startsWith('\\\\')));
    await directory(cwd);
    if (operation === 'list') return await list(cwd, path ?? '.', limit);
    const git = join(cwd, '.git');
    await directory(git);
    check(!await maybe(join(git, 'commondir')));
    const revision = await head(git);
    if (operation === 'head') return { operation, ...revision };
    const base = await realpath(tmpdir());
    const rel = relative(cwd, base);
    check(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep));
    const temp = await mkdtemp(join(base, 'project-inspect-'));
    try { return await inspectGit(cwd, operation, limit, temp, git, revision); }
    finally { await rm(temp, { recursive: true, force: true }); }
  } catch (e) {
    throw fail([denied, 'INVALID_INPUT'].includes(e?.code) ? e.code : unavailable);
  }
}
