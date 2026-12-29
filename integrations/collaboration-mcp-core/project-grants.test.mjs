import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir, userInfo } from 'node:os';
import { dirname, join, parse, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runProjectAccess } from '../../scripts/project-access.mjs';
import { operatorProjectAccess, projectAccess } from './project-grants.mjs';

const windows = process.platform === 'win32';
const canonical = path => windows ? path.toLowerCase() : path;
const cli = new URL('../../scripts/project-access.mjs', import.meta.url);
const invalid = { code: 'INVALID_INPUT' }, unsafe = { code: 'PROJECT_GRANTS_INVALID' };
const yes = async () => true;
const none = cwd => ({ cwd: canonical(cwd), review: false, develop: false, full: false, managed: false });
const args = (action, { cwd, sourceBackend, backend }, scope = 'review', ttl = 30) => [action, '--cwd', cwd, '--from', sourceBackend, '--to', backend, '--scope', scope, ...(action === 'grant' ? ['--ttl-minutes', String(ttl)] : [])];

async function fixture(t) {
  const tmp = await realpath(tmpdir());
  const base = await mkdtemp(join(tmp, 'project-grants-'));
  t.after(async () => {
    assert.ok(dirname(base) === tmp && base.startsWith(join(tmp, 'project-grants-')));
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const cwd = join(base, 'work', 'My Project'), root = join(base, 'auth');
  await mkdir(cwd, { recursive: true });
  const id = { cwd, sourceBackend: 'dsh', backend: 'codex' };
  const run = (argv, confirm = yes) => runProjectAccess(argv, { root, confirm });
  const check = (input = id) => projectAccess(input, { root });
  return { base, cwd, root, id, run, check, ledger: join(root, 'grants.json') };
}

test('no grant is read-only; exact path and direction; full does not imply review', async t => {
  const { cwd, root, id, run, check } = await fixture(t);
  assert.deepEqual(await check(), none(cwd));
  assert.deepEqual(await run(['list']), []);
  await assert.rejects(lstat(root), { code: 'ENOENT' });
  await run(args('grant', id, 'full', 60));
  const expected = { ...none(cwd), full: true, managed: true };
  assert.deepEqual(await check({ ...id, cwd: `${cwd}${sep}.${sep}` }), expected);
  if (windows) assert.deepEqual(await check({ ...id, cwd: cwd.toUpperCase() }), expected);
  const child = join(cwd, 'child');
  await mkdir(child);
  for (const other of [dirname(cwd), child]) assert.deepEqual(await check({ ...id, cwd: other }), none(other));
  assert.deepEqual(await check({ ...id, backend: 'antigravity' }), none(cwd));
  assert.deepEqual(await check({ ...id, sourceBackend: 'codex', backend: 'dsh' }), none(cwd));
  await run(args('grant', id));
  assert.deepEqual(await check(), { ...expected, review: true });
  await run(args('revoke', id, 'full'));
  assert.deepEqual(await check(), { ...none(cwd), managed: true, review: true });
  await run(args('revoke', id));
  assert.deepEqual(await check(), { ...none(cwd), managed: true });
  assert.deepEqual((await run(['list'])).map(r => r.status), ['revoked', 'revoked']);
  await run(args('grant', id, 'review', 10080));
  assert.deepEqual((await run(['list'])).map(r => r.status), ['revoked', 'active']);
});

test('exact TTL boundary and managed tombstone; develop does not imply review or full', async t => {
  const { cwd, run, check } = await fixture(t);
  const route = { cwd, sourceBackend: 'antigravity', backend: 'dsh' };
  const { expiresAt } = await run(args('grant', route, 'develop', 1440));
  const clock = t.mock.method(Date, 'now', () => Date.parse(expiresAt) - 1);
  assert.deepEqual(await check(route), { ...none(cwd), managed: true, develop: true });
  clock.mock.mockImplementation(() => Date.parse(expiresAt));
  assert.deepEqual(await check(route), { ...none(cwd), managed: true });
  assert.equal((await run(['list']))[0].status, 'expired');
});

test('rejects malformed CLI, excessive TTL, unsupported directions, overbroad roots and non-interactive approval before writing', async t => {
  const { cwd, root, id, run, check } = await fixture(t);
  const grant = args('grant', id), toDsh = { ...id, sourceBackend: 'codex', backend: 'dsh' };
  for (const argv of [
    ['list', '--yes'], ['grant'], ['allow'], [...grant, '--cwd', cwd], [...grant, '--yes'], [...grant, '--root', root],
    [...args('revoke', id), '--ttl-minutes', '1'], args('grant', id, 'all'),
    args('grant', id, 'full', 61), args('grant', toDsh, 'develop', 1441),
    ...[0, -1, 1.5, '10e2', ' 1', '01', '1m', 10081].map(value => args('grant', id, 'review', value)),
    ...['*', 'dsh', 'Codex', 'unknown'].map(backend => args('grant', { ...id, backend })),
  ]) await assert.rejects(run(argv), invalid);
  await assert.rejects(run(grant, async () => 'yes'), invalid);
  const file = join(cwd, 'fixture');
  await writeFile(file, 'x');
  for (const path of ['.', '..', '/', parse(cwd).root, userInfo().homedir, tmpdir(), file, `${cwd}*`, `${cwd}\0`, `${cwd}${sep}..`, join(cwd, 'missing')]) {
    await assert.rejects(check({ ...id, cwd: path }), invalid);
    await assert.rejects(run(args('grant', { ...id, cwd: path })), invalid);
  }
  await assert.rejects(projectAccess(id, { root: join(cwd, 'auth') }), invalid);
  await assert.rejects(projectAccess({ ...id, sourceBackend: 'codex' }, { root }), invalid);
  const piped = spawnSync(process.execPath, [fileURLToPath(cli), ...grant], { encoding: 'utf8', input: 'grant review dsh to codex\n' });
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /interactive terminal/);
  await assert.rejects(lstat(root), { code: 'ENOENT' });
});

test('replacement directory never inherits grants, including replacement during confirmation; removed projects can be revoked', async t => {
  const { base, cwd, id, run, check } = await fixture(t);
  await run(args('grant', id));
  const saved = join(base, 'old');
  await assert.rejects(run(args('grant', id, 'full'), async () => {
    assert.equal(dirname(saved), base);
    await rename(cwd, saved);
    await mkdir(cwd);
    return true;
  }), unsafe);
  assert.deepEqual(await check(), { ...none(cwd), managed: true });
  assert.equal((await run(['list']))[0].status, 'directory-changed');
  await run(args('grant', id, 'full'));
  assert.deepEqual(await check(), { ...none(cwd), managed: true, full: true });
  const moved = join(base, 'moved');
  assert.equal(dirname(moved), base);
  await rename(cwd, moved);
  await run(args('revoke', id));
  assert.equal((await run(['list']))[0].status, 'revoked');
});

test('ordinary home projects are allowed, protected roots and their aliases are refused', async t => {
  const { base, id, run, check } = await fixture(t);
  const home = join(base, 'home'), cwd = join(home, 'projects', 'my-app');
  await mkdir(cwd, { recursive: true });
  const account = userInfo();
  const mock = t.mock.method(os, 'userInfo', () => ({ ...account, homedir: home }));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await run(args('grant', { ...id, cwd }));
  assert.equal((await check({ ...id, cwd })).review, true);
  for (const name of ['', '.dsh', '.acpx', '.codex', '.gemini', '.ssh']) {
    const path = join(home, name);
    await mkdir(join(path, 'nested'), { recursive: true });
    const alias = join(base, 'alias' + name);
    await symlink(path, alias, windows ? 'junction' : 'dir');
    for (const target of [path, alias, ...(name ? [join(alias, 'nested')] : [])]) {
      await assert.rejects(run(args('grant', { ...id, cwd: target })), invalid);
    }
  }
});

test('junctions and their children share grants with the real project', async t => {
  const { base, cwd, id, run, check } = await fixture(t);
  const target = join(cwd, 'child'), alias = join(base, 'alias');
  await mkdir(target);
  await symlink(cwd, alias, windows ? 'junction' : 'dir');
  for (const path of [alias, join(alias, 'child')]) {
    const route = { ...id, cwd: path };
    const real = await realpath(path);
    assert.equal((await run(args('grant', route))).cwd, canonical(real));
    assert.equal((await check({ ...id, cwd: real })).review, true);
    await run(args('revoke', route));
    assert.equal((await check(route)).review, false);
  }
});

test('an alias cannot redirect the grants ledger', async t => {
  const { cwd, id, root, run, check } = await fixture(t);
  await symlink(cwd, root, windows ? 'junction' : 'dir');
  await assert.rejects(check(), unsafe);
  await assert.rejects(run(args('grant', id)), unsafe);
  await assert.rejects(lstat(join(cwd, 'grants.json')), { code: 'ENOENT' });
});

test('corrupt, malformed, oversized, missing and hard-linked state fail closed including on operator update', async t => {
  const { base, run, check, ledger, id } = await fixture(t);
  await run(args('grant', id));
  const bytes = await readFile(ledger);
  const { records } = JSON.parse(bytes);
  const malformed = [...records, ...records];
  const sha256 = createHash('sha256').update(JSON.stringify(malformed)).digest('hex');
  for (const bad of ['{', '{}', JSON.stringify({ schemaVersion: 1, records: malformed, sha256 }) + '\n', bytes.toString().replace('review', 'full'), Buffer.alloc(1024 * 1024 + 1)]) {
    await writeFile(ledger, bad);
    await assert.rejects(check(), unsafe);
    await assert.rejects(run(args('grant', id)), unsafe);
    await assert.rejects(run(['list']), unsafe);
  }
  await writeFile(ledger, bytes);
  const old = join(base, 'saved');
  assert.equal(dirname(old), base);
  await rename(ledger, old);
  await assert.rejects(check(), unsafe);
  await link(old, ledger);
  await assert.rejects(check(), unsafe);
});

test('six review directions granted by independent processes; concurrent revocations preserve unrelated updates', async t => {
  const { cwd, root, run, check } = await fixture(t);
  const backends = ['dsh', 'codex', 'antigravity'];
  const routes = backends.flatMap(sourceBackend => backends.filter(target => target !== sourceBackend).map(backend => ({ cwd, sourceBackend, backend })));
  async function child(argv) {
    const code = `import { runProjectAccess } from ${JSON.stringify(cli.href)}; await runProjectAccess(process.argv.slice(2), {root:process.argv[1],confirm:async()=>true})`;
    const worker = spawn(process.execPath, ['--input-type=module', '-e', code, root, ...argv], { stdio: 'inherit', windowsHide: true });
    return (await once(worker, 'exit'))[0];
  }
  assert.deepEqual(await Promise.all(routes.map(route => child(args('grant', route)))), routes.map(() => 0));
  assert.equal((await run(['list'])).length, 6);
  for (const route of routes) assert.deepEqual(await check(route), { ...none(cwd), review: true, managed: true });
  await Promise.all(routes.map((route, i) => run(args(i % 2 ? 'grant' : 'revoke', route))));
  for (const [i, route] of routes.entries()) assert.deepEqual(await check(route), { ...none(cwd), review: !!(i % 2), managed: true });
});

test('mixed-mode defaults never override revocation, expiry or a replaced project; standalone grants are independent', async t => {
  const {base,cwd,root,run} = await fixture(t);
  const policyPath = join(base, 'operator.json');
  await writeFile(policyPath, JSON.stringify({schemaVersion:2,approved:true,workspacePolicy:{mode:'explicit-cwd'},
    defaultPermissionMode:'workspace-write',collaboration:{defaultAccess:'develop',mutualDispatch:true}}));
  const route = {cwd,sourceBackend:'antigravity',backend:'dsh'};
  const options = {root,policyPath};
  const check = async (input = route) => (await projectAccess(input,options)).develop;
  assert.equal(await check(),true);
  await operatorProjectAccess('revoke',{...route,scope:'develop'},yes,options);
  assert.equal(await check(),false);
  const {expiresAt} = await run(args('grant',route,'develop',1));
  assert.equal(await check(),true);
  const clock=t.mock.method(Date,'now',()=>Date.parse(expiresAt));
  assert.equal(await check(),false);
  clock.mock.restore();
  await run(args('grant',route,'develop',1));
  await rename(cwd,join(base,'prior'));
  await mkdir(cwd);
  assert.equal(await check(),false);
  const independent = {root:join(base,'standalone'),policyPath,standalone:true};
  const standalone = (action,id) => runProjectAccess([action,'--standalone',...args(action,id,'develop').slice(1)],{root:independent.root,confirm:yes});
  await assert.rejects(standalone('grant',route),invalid);
  await assert.rejects(projectAccess(route,independent),invalid);
  for(const [sourceBackend,backend] of [['codex','antigravity'],['antigravity','codex']]) {
    const direct={cwd,sourceBackend,backend};
    assert.equal(await check(direct),true);
    assert.equal((await projectAccess(direct,independent)).develop,false);
    await standalone('grant',direct);
    await operatorProjectAccess('revoke',{...direct,scope:'develop'},yes,options);
    assert.equal(await check(direct),false);
    assert.equal((await projectAccess(direct,independent)).develop,true);
    await standalone('revoke',direct);
    assert.equal((await projectAccess(direct,independent)).develop,false);
  }
  assert.equal((await runProjectAccess(['list','--standalone'],{root:independent.root})).length,2);
  await writeFile(policyPath,'bad DSH file');
  assert.equal((await projectAccess({...route,backend:'codex'}, {...independent,root:join(base,'empty')})).develop,false);
});

test('operator policy can enable permanent unsandboxed develop across all six directions while supporting per-project revoke', async t => {
  const { base, cwd, root } = await fixture(t);
  const policyPath = join(base, 'operator-full.json');
  await writeFile(policyPath, JSON.stringify({
    schemaVersion: 2, approved: true, workspacePolicy: { mode: 'explicit-cwd' },
    permissionModes: ['read-only', 'workspace-write', 'danger-full-access'],
    defaultPermissionMode: 'danger-full-access',
    collaboration: { defaultAccess: 'full', mutualDispatch: true, unsandboxedDevelop: true },
  }));
  const options = { root, policyPath };
  const route = { cwd, sourceBackend: 'antigravity', backend: 'codex' };
  const initial = await projectAccess(route, options);
  assert.equal(initial.develop, true);
  assert.equal(initial.full, true);
  assert.equal(initial.unsandboxedDevelop, true);
  await operatorProjectAccess('revoke', { ...route, scope: 'full' }, yes, options);
  const afterRevoke = await projectAccess(route, options);
  assert.equal(afterRevoke.develop, true);
  assert.equal(afterRevoke.full, false);
  assert.equal(afterRevoke.unsandboxedDevelop, undefined);
  const dshRoute = { cwd, sourceBackend: 'antigravity', backend: 'dsh' };
  await operatorProjectAccess('revoke', { ...dshRoute, scope: 'develop' }, yes, options);
  const afterDevRevoke = await projectAccess(dshRoute, options);
  assert.equal(afterDevRevoke.develop, false);
  assert.equal(afterDevRevoke.full, true);
  assert.equal(afterDevRevoke.unsandboxedDevelop, undefined);
});
