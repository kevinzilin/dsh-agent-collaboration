import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectProject } from './project-inspect.mjs';

const win = process.platform === 'win32';
const git = win ? ['C:\\Program Files\\Git\\ucrt64\\bin\\git.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe'].find(p => existsSync(p)) : '/usr/bin/git';
const denied = { code: 'PROJECT_INSPECT_DENIED' }, unavailable = { code: 'PROJECT_INSPECT_UNAVAILABLE' };
const gitTest = git && existsSync(git) ? test : test.skip;

async function fixture(t, init = true) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'inspect-fixture-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'project with spaces');
  await mkdir(cwd);
  const run = (...args) => execFileSync(git, ['-c', 'user.name=secret-author', '-c', 'user.email=private@example.test', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, env: {
      ...(win && { SystemRoot: 'C:\\Windows' }), HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'none'), GIT_ATTR_NOSYSTEM: '1',
    },
  }).trim();
  const inspect = (operation, options) => inspectProject({ cwd, operation, ...options });
  if (init) run('init', '--template=', '--initial-branch=feature/test', '-q');
  return { cwd, base, run, inspect };
}

async function commit(cwd, run) {
  await writeFile(join(cwd, 'changed.txt'), 'private text\n');
  await writeFile(join(cwd, 'gone.txt'), 'old text\n');
  run('add', '--all'); run('commit', '-qm', 'private subject');
  return run('rev-parse', 'HEAD');
}

test('list is bounded and refuses traversal, aliases, linked directories and unrelated arguments', async t => {
  const { cwd, base, inspect } = await fixture(t, false);
  await mkdir(join(cwd, 'dir'));
  await mkdir(join(base, 'private'));
  await symlink(join(base, 'private'), join(cwd, 'link'), win ? 'junction' : 'dir');
  await symlink(join(cwd, 'dir'), join(cwd, 'alias'), win ? 'junction' : 'dir');
  for (const file of ['a.txt','b.txt']) await writeFile(join(cwd, 'dir', file), 'secret');
  const result = await inspect('list', { path: 'dir', limit: 1 });
  assert.equal(result.truncated, true);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].type, 'file');
  assert.deepEqual((await inspect('list')).entries, [{ name: 'dir', type: 'directory' }]);
  for (const path of ['..','dir/../dir','dir\\..\\dir','dir//a','/tmp','C:\\Windows','C:etc','\\\\server\\share','dir:x','dir.','link','alias','alias/a','.git/objects','GIT~1','CON','dir\x00a']) {
    await assert.rejects(inspect('list', { path }), denied);
  }
  for (const options of [{ limit: 0 }, { limit: '1' }, { limit: 101 }, { limit: 1.1 }, { path: null }, { command: 'ls' }, { operation: 'exec' }]) {
    await assert.rejects(inspect('list', options), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(inspect('status', { path: '.' }), { code: 'INVALID_INPUT' });
  await assert.rejects(inspect('head'), unavailable);
});

test('head needs no Git, config, object store or usable temp directory and never follows linked refs', async t => {
  const { cwd, base, inspect } = await fixture(t, false);
  const gitDir = join(cwd, '.git'), ref = 'refs/heads/feature/test', hash = 'a'.repeat(40);
  await mkdir(gitDir);
  await writeFile(join(gitDir, 'HEAD'), `ref: ${ref}\n`);
  await writeFile(join(gitDir, 'packed-refs'), `${hash} ${ref}\n`);
  const key = win ? 'TEMP' : 'TMPDIR', before = process.env[key];
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  process.env[key] = cwd;
  assert.deepEqual(await inspect('head'), { operation: 'head', branch: 'feature/test', hash });
  await writeFile(join(gitDir, 'commondir'), '../outside\n');
  await assert.rejects(inspect('head'), denied);
  await rm(join(gitDir, 'commondir'));
  for (const name of ['../outside', 'CON.txt', 'GIT~1', 'dir:stream', 'a\\b']) {
    await writeFile(join(gitDir, 'HEAD'), `ref: refs/heads/${name}\n`);
    await assert.rejects(inspect('head'), denied);
  }
  await writeFile(join(gitDir, 'HEAD'), `ref: ${ref}\n`);
  await symlink(base, join(gitDir, 'refs'), win ? 'junction' : 'dir');
  await assert.rejects(inspect('head'), denied);
});

gitTest('isolated Git reports only metadata; staged and unstaged counts and limit are independent', async t => {
  const { cwd, run, inspect } = await fixture(t);
  assert.deepEqual(await inspect('head'), { operation: 'head', branch: 'feature/test', hash: null });
  assert.deepEqual((await inspect('status')).files, []);
  const hash = await commit(cwd, run);
  assert.deepEqual(await inspect('head'), { operation: 'head', branch: 'feature/test', hash });
  run('commit', '--allow-empty', '-qm', 'another secret');
  const latest = run('rev-parse', 'HEAD');
  run('gc', '--quiet');
  assert.equal((await inspect('head')).hash, latest);
  const log = await inspect('log', { limit: 1 });
  assert.equal(log.firstParent && log.truncated, true);
  assert.deepEqual(log.commits, [{ hash: latest, date: run('log', '-1', '--format=%cI') }]);
  assert.deepEqual((await inspect('status')).files, []);
  await appendFile(join(cwd, 'changed.txt'), 'staged\n');
  run('add', 'changed.txt');
  await appendFile(join(cwd, 'changed.txt'), 'extra secret\n');
  await rm(join(cwd, 'gone.txt'));
  await writeFile(join(cwd, 'untracked'), 'secret');
  const index = join(cwd, '.git', 'index'), snapshot = await readFile(index), before = await lstat(index);
  const status = await inspect('status');
  assert.equal(status.trackedOnly && !status.renames, true);
  assert.deepEqual(status.files, [ { path: 'changed.txt', index: 'M', worktree: 'M' }, { path: 'gone.txt', index: ' ', worktree: 'D' } ]);
  const diff = await inspect('diff', { limit: 1 });
  assert.deepEqual(diff.summary, { files: 2, staged: 1, unstaged: 2 });
  assert.equal(diff.truncated && diff.files.length === 1, true);
  assert.doesNotMatch(JSON.stringify({ log, status, diff }), /secret|private|example\.test/);
  assert.deepEqual(await readFile(index), snapshot);
  assert.equal((await lstat(index)).mtimeMs, before.mtimeMs);
  assert.equal((await readdir(join(cwd, '.git'))).some(f => f.endsWith('.lock')), false);
});

gitTest('does not inherit Git config, tracing, external commands, object store or index from environment', async t => {
  const { cwd, base, run, inspect } = await fixture(t);
  const hash = await commit(cwd, run), marker = join(base, 'would-have-run');
  const env = { GIT_DIR: base, GIT_WORK_TREE: base, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: `touch ${marker}`, GIT_TRACE: marker, GIT_OBJECT_DIRECTORY: base, GIT_INDEX_FILE: marker, GIT_CONFIG_GLOBAL: marker, GIT_EXEC_PATH: base, GIT_PAGER: 'false', GIT_EXTERNAL_DIFF: 'false', PATH: base };
  for (const [k, value] of Object.entries(env)) {
    const original = process.env[k];
    t.after(() => { if (original === undefined) delete process.env[k]; else process.env[k] = original; });
    process.env[k] = value;
  }
  assert.equal((await inspect('log')).commits[0].hash, hash);
  assert.deepEqual((await inspect('diff')).files, []);
  assert.equal(existsSync(marker), false);
});

gitTest('isolated commands ignore routine repository preferences instead of applying them', async t => {
  const { cwd, run, inspect } = await fixture(t);
  const hash = await commit(cwd, run);
  await appendFile(join(cwd, '.git', 'config'), `
[pull]
  rebase = true
[branch "feature/test"]
  description = private
[merge]
  conflictStyle = diff3
[push]
  default = simple
[fetch]
  prune = true
[gc]
  auto = 0
[init]
  defaultBranch = main
[user]
  signingKey = private
[color]
  ui = always
[credential]
  helper = manager
[remote "origin"]
  url = https://example.invalid/private
  prune = true
[status]
  showUntrackedFiles = all
`);
  await writeFile(join(cwd, 'untracked'), 'private');
  assert.deepEqual((await inspect('status')).files, []);
  assert.equal((await inspect('diff')).summary.files, 0);
  assert.equal((await inspect('log')).commits[0].hash, hash);
});

gitTest('rejects unsafe config, object alternates and linked Git directories; errors withhold paths', async t => {
  const { cwd, base, run, inspect } = await fixture(t);
  await commit(cwd, run);
  const config = join(cwd, '.git', 'config'), original = await readFile(config);
  for (const key of ['core.fsmonitor', 'core.hooksPath', 'core.worktree', 'core.pager', 'core.editor', 'core.gitProxy', 'core.sshCommand',
    'core.alternateRefsCommand', 'pager.log', 'filter.test.clean', 'filter.test.process', 'diff.external', 'diff.test.textconv',
    'diff.test.command', 'merge.test.driver', 'protocol.file.allow', 'submodule.test.url', 'uploadpack.packObjectsHook',
    'remote.origin.uploadpack', 'include.path', 'includeIf.gitdir:*.path']) {
    run('config', '--local', key, 'private-value');
    await assert.rejects(inspect('status'), e => e.code === denied.code && e.message === e.code);
    await writeFile(config, original);
  }
  const alt = join(cwd, '.git', 'objects', 'info', 'alternates');
  await mkdir(join(cwd, '.git', 'objects', 'info'), { recursive: true });
  await writeFile(alt, base);
  assert.equal((await inspect('head')).branch, 'feature/test');
  await assert.rejects(inspect('log'), denied);
  await rm(alt);
  await symlink(base, join(cwd, '.git', 'objects', 'aa-linked'), win ? 'junction' : 'dir');
  await assert.rejects(inspect('diff'), denied);
  const child = join(cwd, 'nested');
  await mkdir(child);
  await assert.rejects(inspectProject({ cwd: child, operation: 'head' }), unavailable);
  await writeFile(join(child, '.git'), 'gitdir: ../.git\n');
  await assert.rejects(inspectProject({ cwd: child, operation: 'head' }), denied);
});

gitTest('rejects junction at a tracked parent before looking up worktree changes', async t => {
  const { cwd, base, run, inspect } = await fixture(t);
  const dir = join(cwd, 'dir');
  await mkdir(dir); await writeFile(join(dir, 'a'), 'private');
  run('add', '--all'); run('commit', '-qm', 'private');
  await rm(dir, { recursive: true });
  await symlink(base, dir, win ? 'junction' : 'dir');
  await assert.rejects(inspect('status'), denied);
});

gitTest('refuses submodule configuration, hard links and ref traversal; handles detached HEAD', async t => {
  const { cwd, base, run, inspect } = await fixture(t);
  const hash = await commit(cwd, run);
  run('checkout', '-q', '--detach', hash);
  assert.deepEqual(await inspect('head'), { operation: 'head', branch: null, hash });
  await writeFile(join(cwd, '.gitmodules'), '[submodule "a"]\n\tpath = ../outside\n');
  await assert.rejects(inspect('status'), denied);
  await rm(join(cwd, '.gitmodules'));
  await link(join(cwd, 'changed.txt'), join(base, 'alias'));
  await assert.rejects(inspect('status'), denied);
  await writeFile(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/../../outside\n');
  await assert.rejects(inspect('head'), denied);
});
