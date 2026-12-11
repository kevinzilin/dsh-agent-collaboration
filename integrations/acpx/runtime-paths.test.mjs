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
test('release-local acpx has exact version and portable URLs including spaces', async t => {
  const f = await fixture(t); await acpx(f);
  const result = resolveAcpxPaths(f.options);
  assert.equal(result.cli, join(f.root, 'node_modules/acpx/dist/cli.js'));
  assert.equal(result.runtimeUrl, pathToFileURL(join(f.root, 'node_modules/acpx/dist/runtime.js')).href);
  await acpx(f, '0.24.0');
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
test('Codex explicit binary stays explicit and adapter version remains pinned', async t => {
  const f = await fixture(t); await adapter(f);
  const binary = await f.put('chosen codex.exe');
  assert.equal(resolveCodexLaunchPaths({ ...f.options, env: { CODEX_PATH: binary } }).codexPath, binary);
  assert.throws(() => resolveCodexLaunchPaths({ ...f.options, env: { CODEX_PATH: 'codex' } }), { code: 'RUNTIME_PATH_INVALID' });
  await f.pkg('@agentclientprotocol/codex-acp', '2.14.0');
  assert.throws(() => resolveCodexLaunchPaths({ ...f.options, env: { CODEX_PATH: binary } }), { code: 'RUNTIME_VERSION_UNSUPPORTED' });
});
test('Codex platform executable resolves only from adapter transitive dependencies', async t => {
  const f = await fixture(t); await adapter(f); await f.pkg('@openai/codex', '0.172.0');
  await f.pkg('@openai/codex-win32-x64', '0.172.0');
  const binary = await f.put('node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
  assert.equal(resolveCodexLaunchPaths({ ...f.options, platform: 'win32', arch: 'x64' }).codexPath, binary);
  assert.throws(() => resolveCodexLaunchPaths({ ...f.options, platform: 'unknown', arch: 'x64' }), { code: 'RUNTIME_PLATFORM_UNSUPPORTED' });
});
test('Codex missing optional executable fails without PATH or global lookup', async t => {
  const f = await fixture(t); await adapter(f); await f.pkg('@openai/codex', '0.172.0');
  assert.throws(() => resolveCodexLaunchPaths({ ...f.options, platform: 'win32', arch: 'x64' }), { code: 'DEPENDENCY_MISSING' });
});
