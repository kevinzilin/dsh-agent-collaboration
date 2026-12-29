import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgyLaunchPath, resolveCodexLaunchPaths } from './runtime-paths.mjs';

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
async function adapter(f) {
  await f.pkg('@agentclientprotocol/codex-acp', '2.13.0');
  await f.put('node_modules/@agentclientprotocol/codex-acp/dist/index.js');
}
test('missing dependency fails only on resolution, without import-time global fallback', async t => {
  const f = await fixture(t);
  assert.throws(() => resolveCodexLaunchPaths(f.options), { code: 'DEPENDENCY_MISSING' });
});
test('AGY uses explicit paths before home JSON and never searches PATH or the project', async t => {
  const f = await fixture(t);
  const exe = await f.put('tools with spaces/agy.exe');
  const env = { PATH: f.root };
  const resolve = () => resolveAgyLaunchPath({ home:f.root, env, platform:'linux' });
  await f.put('agy');
  assert.throws(resolve, { code:'DEPENDENCY_MISSING' });
  const config = agent => f.put('.acpx/config.json', JSON.stringify({ agents:{ antigravity:agent } }));
  for (const agent of [{command:exe}, {command:'"'+exe+'" acp'}, {command:exe+' acp'}, {argv:[exe,'acp']}]) {
    await config(agent);
    assert.equal(resolve(), exe);
  }
  for (const agent of [{command:'agy'}, {command:exe+' --other'}, {command:process.execPath}, {argv:[exe,'other']}]) {
    await config(agent);
    assert.throws(resolve, { code:'RUNTIME_PATH_INVALID' });
  }
  await f.put('.acpx/config.json', '{');
  assert.throws(resolve, { code:'RUNTIME_PATH_INVALID' });
  env.DSH_AGY_PATH = exe;
  assert.equal(resolve(), exe);
  await config({command:exe});
  for (const bad of ['agy', '', process.execPath, exe+'\0']) {
    env.DSH_AGY_PATH = bad;
    assert.throws(resolve, { code:'RUNTIME_PATH_INVALID' });
  }
  env.DSH_AGY_PATH = join(f.root, 'missing', 'agy');
  assert.throws(resolve, { code:'DEPENDENCY_MISSING' });
});

test('Windows AGY defaults are limited to the install bin and prefer the executable', async t => {
  const f = await fixture(t);
  const resolve = () => resolveAgyLaunchPath({ home:f.root, env:{LocalAppData:f.root}, platform:'win32' });
  assert.throws(resolve, { code:'DEPENDENCY_MISSING' });
  for (const name of ['agy.cmd','agy.exe']) {
    const path = await f.put('Programs/Antigravity/bin/'+name);
    assert.equal(resolve(), path);
  }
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
