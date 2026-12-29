import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { discoverInstalledRuntime } from './runtime-discovery.mjs';

const version = '1.2.3-beta.1';
const executable = 'C:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe';
const installDir = 'C:\\Apps\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh';
const env = { DSH_NODE_EXECUTABLE: executable, DSH_INSTALL_DIR: installDir };
const fs = { realpath: async p => p, stat: async () => ({ isFile: () => true }) };
const noExec = () => assert.fail('No process may start');
const metadata = JSON.stringify({ name: '@deepseek-ai/dsh', version });

async function fixture(t, manifest = { name: '@deepseek-ai/dsh', version }) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'node'), cli = join(root, 'cli');
  await mkdir(join(cli, 'lib'), { recursive: true });
  await writeFile(runtime, 'fixture, never executed');
  await writeFile(join(cli, 'lib', 'bin.js'), 'throw Error("must not import CLI")');
  await writeFile(join(cli, 'package.json'), JSON.stringify(manifest));
  return { root, runtime, cli, args: { env: { DSH_NODE_EXECUTABLE: runtime, DSH_INSTALL_DIR: cli }, execFile: noExec } };
}

test('explicit filesystem install verifies package and entry without execution', async t => {
  const x = await fixture(t);
  const result = await discoverInstalledRuntime(x.args);
  assert.deepEqual(result, { executable: x.runtime, cliPath: join(x.cli, 'lib', 'bin.js'), version });
});

test('wrong package, version and oversized metadata fail closed without execution', async t => {
  for (const manifest of [{ name: 'wrong', version }, { name: '@deepseek-ai/dsh', version: 'oops' }, { name: '@deepseek-ai/dsh', version, extra: 'x'.repeat(65536) }]) {
    const x = await fixture(t, manifest);
    await assert.rejects(discoverInstalledRuntime(x.args), { code: 'DSH_ACP_RUNTIME_INVALID_INSTALLATION' });
  }
});

test('missing CLI entry is not a valid installation', async t => {
  const x = await fixture(t);
  await rm(join(x.cli, 'lib', 'bin.js'));
  await assert.rejects(discoverInstalledRuntime(x.args), { code: 'DSH_ACP_RUNTIME_INVALID_INSTALLATION' });
});

test('partial, relative or null-byte trusted paths never fall back', async () => {
  for (const bad of [{ DSH_NODE_EXECUTABLE: executable }, { ...env, DSH_INSTALL_DIR: 'relative' }, { ...env, DSH_NODE_EXECUTABLE: `${executable}\0` }, { ...env, DSH_INSTALL_DIR: '' }]) {
    await assert.rejects(discoverInstalledRuntime({ env: { LOCALAPPDATA: 'C:\\Local', ...bad }, platform: 'win32', fs, execFile: noExec }), { code: 'DSH_ACP_RUNTIME_INVALID_CONFIG' });
  }
});

test('unsupported platform does not search PATH and default ASAR does not spawn', async () => {
  await assert.rejects(discoverInstalledRuntime({ env: { PATH: '/usr/bin' }, platform: 'linux', execFile: noExec }), { code: 'DSH_ACP_RUNTIME_NOT_FOUND' });
  await assert.rejects(discoverInstalledRuntime({ env, platform: 'win32', fs, execFile: noExec }), { code: 'DSH_ACP_RUNTIME_PROBE_REQUIRED' });
});

test('explicit ASAR probe is fixed, bounded and strips all ambient credential/config injection', async () => {
  let calls = 0;
  const result = await discoverInstalledRuntime({ env: { dsh_node_executable:executable, dsh_install_dir:installDir, SYSTEMROOT: 'C:\\Windows', NODE_OPTIONS: '--require evil', NODE_PATH: 'evil', DSH_HOME: 'SECRET', API_KEY: 'SECRET', PATH: 'evil' }, platform: 'win32', fs, probeAsar: true,
    execFile: (file, args, options, cb) => {
      calls++;
      assert.equal(file, executable);
      assert.equal(args[0], '-e'); assert.equal(args[2], '--'); assert.equal(args[3], installDir);
      assert.match(args[1], /process\.versions\.electron/);
      assert.doesNotMatch(args[1], /require\([^)]*bin\.js|session\/prompt|DSH_HOME/);
      assert.equal(options.shell, false); assert.equal(options.timeout, 5000); assert.equal(options.maxBuffer, 4096);
      assert.deepEqual(options.env, { ELECTRON_RUN_AS_NODE: '1', SystemRoot: 'C:\\Windows' });
      cb(null, metadata);
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { executable, cliPath: win32.join(installDir, 'lib', 'bin.js'), version });
});

test('Windows fallback probes only the known LOCALAPPDATA install', async () => {
  const local = 'C:\\Users\\fixture\\AppData\\Local';
  let seen;
  const result = await discoverInstalledRuntime({ env: { LOCALAPPDATA: local }, platform: 'win32', fs, probeAsar: true, execFile: (file, args, options, cb) => { seen = { file, args }; cb(null, metadata); } });
  assert.equal(result.executable, win32.join(local, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'));
  assert.equal(seen.args[3], win32.join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'));
});

test('probe errors, malformed, excessive or extra output stay bounded and sanitized', async () => {
  for (const output of ['SECRET garbage', 'x'.repeat(4097), '{"name":"@deepseek-ai/dsh","version":"1.2.3","secret":"SECRET"}', 'null']) {
    await assert.rejects(discoverInstalledRuntime({ env, platform: 'win32', fs, probeAsar: true, execFile: (_file, _args, _opts, cb) => cb(null, output) }), e => e.code === 'DSH_ACP_RUNTIME_PROBE_FAILED' && !e.message.includes('SECRET'));
  }
  for (const code of ['ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER']) {
    await assert.rejects(discoverInstalledRuntime({ env, platform: 'win32', fs, probeAsar: true, execFile: (_file, _args, _opts, cb) => cb(Object.assign(Error('SECRET'), { code }), metadata) }), e => e.code === 'DSH_ACP_RUNTIME_PROBE_FAILED' && !e.message.includes('SECRET'));
  }
});

test('missing executable refuses before starting any probe', async () => {
  await assert.rejects(discoverInstalledRuntime({ env, platform: 'win32', fs: { realpath: async () => { throw Error('SECRET'); } }, probeAsar: true, execFile: noExec }), e => e.code === 'DSH_ACP_RUNTIME_NOT_FOUND' && !e.message.includes('SECRET'));
});

test('real installed control probe is explicit opt-in and never imports CLI', { skip: process.env.DSH_DISCOVERY_REAL_PROBE !== '1' }, async () => {
  const result = await discoverInstalledRuntime({ probeAsar: true });
  assert.match(result.version, /^\d+\.\d+\.\d+/);
  assert.ok(result.cliPath.endsWith(join('lib', 'bin.js')));
});
