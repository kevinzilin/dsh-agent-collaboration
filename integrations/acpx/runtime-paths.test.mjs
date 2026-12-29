import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAcpxPaths, resolveAcpxConfigurePaths, resolveCodexLaunchPaths } from './runtime-paths.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'portable-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (relative, text = '') => {
    const target = join(root, relative); await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, text); return target;
  };
  const pkg = (name, version, extra = {}) => put(`node_modules/${name}/package.json`, JSON.stringify({ name, version, ...extra }));
  return { root, put, pkg, options: { root, env: {} } };
}
async function acpx(f, version = '0.23.0') {
  await f.pkg('acpx', version);
  for (const entry of ['cli.js', 'runtime.js', 'queue-owner-runtime-gIOqwtV0.js', 'ipc-CyhxsuDZ.js']) await f.put(`node_modules/acpx/dist/${entry}`);
}
async function adapter(f) {
  await f.pkg('@agentclientprotocol/codex-acp', '2.13.0');
  await f.put('node_modules/@agentclientprotocol/codex-acp/dist/index.js');
}
test('missing dependency fails only on resolution, without import-time global fallback', async t => {
  const f = await fixture(t);
  assert.throws(() => resolveAcpxPaths(f.options), { code: 'DEPENDENCY_MISSING' });
  assert.throws(() => resolveCodexLaunchPaths(f.options), { code: 'DEPENDENCY_MISSING' });
});
test('release-local acpx accepts 0.x and returns portable URLs including spaces', async t => {
  const f = await fixture(t); await acpx(f);
  const result = resolveAcpxPaths(f.options);
  assert.equal(result.cli, join(f.root, 'node_modules/acpx/dist/cli.js'));
  assert.equal(result.runtimeUrl, pathToFileURL(join(f.root, 'node_modules/acpx/dist/runtime.js')).href);
  await acpx(f, '0.24.0');
  assert.deepEqual(resolveAcpxPaths(f.options), result);
  await acpx(f, '1.0.0');
  assert.throws(() => resolveAcpxPaths(f.options), { code: 'RUNTIME_VERSION_UNSUPPORTED' });
});
test('explicit package override is absolute, validated, and never falls back', async t => {
  const f = await fixture(t); await acpx(f);
  const env = { DSH_ACPX_PACKAGE_DIR: join(f.root, 'node_modules/acpx') };
  assert.ok(resolveAcpxPaths({ root: join(f.root, 'missing-root'), env }).cli);
  for (const bad of ['', 'relative', 'bad\0path']) assert.throws(() => resolveAcpxPaths({ ...f.options, env: { DSH_ACPX_PACKAGE_DIR: bad } }), { code: 'RUNTIME_PATH_INVALID' });
  assert.throws(() => resolveAcpxPaths({ ...f.options, env: { DSH_ACPX_PACKAGE_DIR: join(f.root, 'missing') } }), { code: 'DEPENDENCY_MISSING' });
});
test('configure lock dependency resolves npm-hoisted exported subpath', async t => {
  const f = await fixture(t); await acpx(f);
  await f.pkg('@openclaw/fs-safe', '0.28.2', { exports: { './file-lock': './dist/file-lock.js' } });
  const lock = await f.put('node_modules/@openclaw/fs-safe/dist/file-lock.js');
  const result = resolveAcpxConfigurePaths(f.options);
  assert.equal(result.locksUrl, pathToFileURL(lock).href);
  assert.match(result.engineUrl, /queue-owner-runtime-gIOqwtV0\.js$/);
});
test('configure refuses absent pinned internals instead of selecting other chunks', async t => {
  const f = await fixture(t); await f.pkg('acpx', '0.23.0');
  await f.put('node_modules/acpx/dist/cli.js'); await f.put('node_modules/acpx/dist/runtime.js');
  assert.throws(() => resolveAcpxConfigurePaths(f.options), { code: 'DEPENDENCY_MISSING' });
});
test('Codex explicit binary stays explicit and adapter accepts semver 2.x', async t => {
  const f = await fixture(t); await adapter(f);
  const binary = await f.put('chosen codex.exe');
  assert.equal(resolveCodexLaunchPaths({ ...f.options, env: { CODEX_PATH: binary } }).codexPath, binary);
  assert.throws(() => resolveCodexLaunchPaths({ ...f.options, env: { CODEX_PATH: 'codex' } }), { code: 'RUNTIME_PATH_INVALID' });
  const launch = () => resolveCodexLaunchPaths({ ...f.options, env: { CODEX_PATH: binary } });
  for (const version of ['2.13.0', '2.14.1', '2.15.0-beta.1', '2.16.0-rc.2+build.1']) {
    await f.pkg('@agentclientprotocol/codex-acp', version);
    assert.equal(launch().codexPath, binary);
  }
  for (const version of ['1.9.0', '3.0.0', '2.1', '2.01.0', '2.0.0-01', '2.0.0+.', '2.0.0 dirty', null]) {
    await f.pkg('@agentclientprotocol/codex-acp', version);
    assert.throws(launch, { code: 'RUNTIME_VERSION_UNSUPPORTED' });
  }
});

test('Windows npm install follows upgrades in place and never selects the adapter CLI', async t => {
  const f = await fixture(t); await adapter(f);
  const root = 'npm/node_modules/@openai/codex';
  const options = { root: f.root, env: { AppData: f.root }, platform: 'win32', arch: 'x64' };
  const exe = 'vendor/x86_64-pc-windows-msvc/bin/codex.exe';
  await f.pkg('@openai/codex', '0.172.0');
  await f.put('node_modules/@openai/codex/' + exe);
  const resolve = () => resolveCodexLaunchPaths(options);
  assert.throws(resolve, { code: 'DEPENDENCY_MISSING' });
  const platform = root + '/node_modules/@openai/codex-win32-x64';
  const path = await f.put(platform + '/' + exe);
  for (const version of ['0.177.3', '1.0.0']) {
    const name = '@openai/codex';
    await f.put(root + '/package.json', JSON.stringify({ name, version, optionalDependencies: { '@openai/codex-win32-x64': 'npm:@openai/codex@' + version } }));
    await f.put(platform + '/package.json', JSON.stringify({ name, version }));
    assert.equal(resolve().codexPath, path);
    assert.equal(resolve().codexVersion, version);
  }
  options.env.DSH_CODEX_PACKAGE_DIR = join(f.root, 'absent');
  assert.throws(resolve, { code: 'DEPENDENCY_MISSING' });
  options.env.CODEX_PATH = await f.put('selected.exe');
  assert.equal(resolve().codexPath, options.env.CODEX_PATH);
  options.env.CODEX_PATH = join(f.root, 'missing.exe');
  assert.throws(resolve, { code: 'DEPENDENCY_MISSING' });
});
test('explicit package supports bundled vendor, rejects invalid installs and never searches PATH', async t => {
  const f = await fixture(t); await adapter(f);
  const options = { root: f.root, env: { PATH: f.root }, platform: 'linux', arch: 'x64' };
  const resolve = () => resolveCodexLaunchPaths(options);
  const exe = await f.put('install/vendor/x86_64-unknown-linux-musl/bin/codex');
  assert.throws(resolve, { code: 'DEPENDENCY_MISSING' });
  options.env.DSH_CODEX_PACKAGE_DIR = 'install';
  assert.throws(resolve, { code: 'RUNTIME_PATH_INVALID' });
  options.env.DSH_CODEX_PACKAGE_DIR = join(f.root, 'install');
  await f.put('install/package.json', '{"name":"other"}');
  assert.throws(resolve, { code: 'RUNTIME_PACKAGE_INVALID' });
  await f.put('install/package.json', '{"name":"@openai/codex"}');
  assert.equal(resolve().codexPath, exe);
  options.arch = 'arm64';
  assert.throws(resolve, { code: 'DEPENDENCY_MISSING' });
  options.platform = 'unknown';
  assert.throws(resolve, { code: 'RUNTIME_PLATFORM_UNSUPPORTED' });
});
