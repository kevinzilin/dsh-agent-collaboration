import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { resolveInstalledPolicy } from './installed-policy.mjs';
const home = resolve('.');
const found = { executable: join(home, 'dsh.exe'), cliPath: join(home, 'lib', 'bin.js'), version: '0.2.2-rc.5' };
const policy = { schemaVersion: 2, approved: true, runtime: { mode: 'installed' }, permissionModes: ['read-only', 'workspace-write'], defaultPermissionMode: 'read-only' };
test('installed mode derives only trusted runtime and standard config locations, no credential copy', async () => {
  const config = await resolveInstalledPolicy(policy, { home, env: { USERPROFILE: home, API_KEY: 'MUST_NOT_COPY', NODE_OPTIONS: 'MUST_NOT_COPY' }, discover: async () => found });
  assert.equal(config.launch.executable, found.executable);
  assert.equal(config.launch.env.DSH_HOME, join(home, '.dsh'));
  assert.equal(config.launch.env.API_KEY, undefined);
  assert.equal(config.launch.env.NODE_OPTIONS, undefined);
  assert.equal(config.launch.env.DSH_AGENTS_HOME, undefined);
  assert.equal(config.launch.env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(config.launch.env.DSH_TELEMETRY_DISABLED, '1');
  assert.equal(config.launch.args[2], 'acp');
  assert.deepEqual(config.launch.control.permissionModes, ['read-only', 'workspace-write']);
});
test('verified provider metadata is passed before private control overlay and changed bytes refuse launch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provider-policy-')); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'provider.json');
  const text = JSON.stringify([{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { sub: { apiKeyEnv: 'FIXTURE_KEY_REF', api: 'openai-responses', baseURL: 'https://example.invalid/v1', models: [{ id: 'fixture', reasoningEfforts: { high: 'high' } }] } } } }]);
  await writeFile(path, text); const sha256 = createHash('sha256').update(text).digest('hex');
  const p = { ...policy, runtime: { mode: 'installed', providerPatch: { path, sha256 } } };
  const result = await resolveInstalledPolicy(p, { home, env: {}, discover: async () => found });
  assert.deepEqual(result.launch.args.slice(3, 6), ['--patch', path, '--patch']);
  await writeFile(path, text + ' ');
  await assert.rejects(resolveInstalledPolicy(p, { home, env: {}, discover: async () => { throw Error('must not reach runtime'); } }), { code: 'DSH_ACP_PROVIDER_PATCH_HASH_MISMATCH' });
});
test('no implicit enable, arbitrary argv injection or silent installed upgrade', async () => {
  for (const p of [{ ...policy, approved: false }, { ...policy, launch: {} }, { ...policy, runtime: { mode: 'installed', argv: [] } }]) await assert.rejects(resolveInstalledPolicy(p, { home, env: {}, discover: async () => found }));
  await assert.rejects(resolveInstalledPolicy(policy, { home, env: {}, discover: async () => ({ ...found, version: '0.2.3' }) }), { code: 'DSH_ACP_RUNTIME_VERSION' });
  const v1 = { schemaVersion: 1, launch: { env: { fixture: true } } };
  assert.deepEqual(await resolveInstalledPolicy(v1), v1);
});
