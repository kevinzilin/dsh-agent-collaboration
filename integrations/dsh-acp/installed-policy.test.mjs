import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { resolveInstalledPolicy, restrictForCodex } from './installed-policy.mjs';
const home = resolve('.');
const found = { executable: join(home, 'dsh.exe'), cliPath: join(home, 'lib', 'bin.js'), version: '0.3.0-rc.1' };
const policy = { schemaVersion: 2, approved: true, runtime: { mode: 'installed', expectedVersion: '0.3.0-rc.1' }, permissionModes: ['read-only', 'workspace-write'], defaultPermissionMode: 'read-only' };
test('Codex derives a guarded read-only default without modifying operator policy, models or workspace', async () => {
  const resolved = await resolveInstalledPolicy({ ...policy, defaultPermissionMode: 'danger-full-access',
    permissionModes: ['danger-full-access', 'workspace-write', 'read-only'], workspacePolicy: { mode: 'exact', paths: [home] },
    allowedSelections: [{ model: 'test' }], defaultSelection: { model: 'test' }, mcpServers: [{ name: 'codex' }] },
  { home, env: {}, discover: async () => found });
  const original = structuredClone(resolved);
  const guarded = restrictForCodex(resolved);
  assert.deepEqual(resolved, original);
  assert.equal(guarded.defaultPermissionMode, 'read-only');
  assert.equal(guarded.launch.env.DSH_PERMISSION_MODE, 'read-only');
  assert.deepEqual(guarded.launch.control, { permissionModes: ['read-only', 'workspace-write', 'danger-full-access'], toolGuard: 'codex' });
  assert.deepEqual(guarded.permissionModes, guarded.launch.control.permissionModes);
  assert.deepEqual(guarded.mcpServers, []);
  for (const field of ['allowedSelections', 'defaultSelection', 'workspacePolicy']) assert.deepEqual(guarded[field], original[field]);
  assert.deepEqual(guarded.launch.args, original.launch.args);
  assert.deepEqual(restrictForCodex(guarded), guarded);
  resolved.launch.control.permissionModes = ['read-only'];
  assert.deepEqual(restrictForCodex(resolved).permissionModes, ['read-only']);
});
test('Codex never adds a missing read-only authorization or accepts a custom/v1 launch', async () => {
  const resolvePolicy = changes => resolveInstalledPolicy({ ...policy, ...changes }, { home, env: {}, discover: async () => found });
  const readOnly = await resolvePolicy({ permissionModes: ['read-only'] });
  assert.deepEqual(restrictForCodex(readOnly).launch.control.permissionModes, ['read-only']);
  for (const value of [undefined, policy, { ...readOnly, schemaVersion: 1 }, { ...readOnly, approved: false },
    { ...readOnly, runtime: { mode: 'custom' } }, { ...readOnly, permissionModes: ['read-only', 'read-only'] },
    { ...readOnly, launch: { ...readOnly.launch, overlay: 'other' } },
    { ...readOnly, launch: { ...readOnly.launch, control: { permissionModes: ['workspace-write'] } } },
    await resolvePolicy({ permissionModes: ['workspace-write', 'danger-full-access'], defaultPermissionMode: 'workspace-write' })]) {
    assert.throws(() => restrictForCodex(value), { code: 'DSH_ACP_POLICY_DENIED' });
  }
});
test('installed mode derives only trusted runtime and standard config locations, no credential copy', async () => {
  const config = await resolveInstalledPolicy(policy, { home, env: { USERPROFILE: home, API_KEY: 'MUST_NOT_COPY', NODE_OPTIONS: 'MUST_NOT_COPY' }, discover: async () => found });
  assert.equal(config.launch.executable, found.executable);
  assert.equal(config.launch.env.DSH_HOME, join(home, '.dsh'));
  assert.equal(config.launch.env.API_KEY, undefined);
  assert.equal(config.launch.env.NODE_OPTIONS, undefined);
  assert.equal(config.launch.env.DSH_AGENTS_HOME, undefined);
  assert.equal(config.launch.env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(config.launch.env.DSH_TELEMETRY_DISABLED, '1');
  assert.deepEqual(config.launch.entry, { cliPath: found.cliPath, profile: 'acp' });
  assert.deepEqual(config.launch.args, [found.cliPath, '--profile', 'acp', '--patch', config.launch.overlay]);
  assert.equal(config.launch.runtimeVersion, '0.3.0-rc.1');
  assert.equal(config.launch.versionNote, undefined);
  assert.deepEqual(config.launch.control.permissionModes, ['read-only', 'workspace-write']);
});
test('verified provider metadata is passed before private control overlay and changed bytes refuse launch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provider-policy-')); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'provider.json');
  const text = JSON.stringify([{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { sub: { apiKeyEnv: 'SUB_API_KEY', api: 'openai-responses', baseURL: 'https://example.invalid/v1', models: [{ id: 'fixture', reasoningEfforts: { high: 'high' } }] } } } }]);
  await writeFile(path, text); const sha256 = createHash('sha256').update(text).digest('hex');
  const p = { ...policy, runtime: { mode: 'installed', expectedVersion: '0.3.0-rc.1', providerPatch: { path, sha256 } } };
  const result = await resolveInstalledPolicy(p, { home, env: { SUB_API_KEY: 'FAKE_FIXTURE', STRATA_LOCAL_API_KEY: 'UNDECLARED', DSH_PERMISSION_MODE: 'danger-full-access' }, discover: async () => found });
  assert.equal(result.launch.providerPatch, path);
  assert.deepEqual(result.launch.args, [found.cliPath, '--profile', 'acp', '--patch', path, '--patch', result.launch.overlay]);
  assert.equal(result.launch.env.SUB_API_KEY, 'FAKE_FIXTURE');
  assert.equal(result.launch.env.STRATA_LOCAL_API_KEY, undefined);
  assert.equal(result.launch.env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(result.launch.providerRouteHashes.length, 1);
  assert.doesNotMatch(JSON.stringify(p), /FAKE_FIXTURE/);
  const invalid = text.replace('SUB_API_KEY', 'DSH_PERMISSION_MODE'); await writeFile(path, invalid);
  const injected = { ...p, runtime: { ...p.runtime, providerPatch: { path, sha256: createHash('sha256').update(invalid).digest('hex') } } };
  await assert.rejects(resolveInstalledPolicy(injected, { home, env: {}, discover: async () => { throw Error('must not reach runtime'); } }), { code: 'DSH_ACP_PROVIDER_PATCH_INVALID_DOCUMENT' });
  await writeFile(path, text + ' ');
  await assert.rejects(resolveInstalledPolicy(p, { home, env: {}, discover: async () => { throw Error('must not reach runtime'); } }), { code: 'DSH_ACP_PROVIDER_PATCH_HASH_MISMATCH' });
});
test('no implicit enable, arbitrary argv injection or silent installed upgrade', async () => {
  for (const p of [{ ...policy, approved: false }, { ...policy, launch: {} }, { ...policy, runtime: { mode: 'installed', argv: [] } }, { ...policy, runtime: { mode: 'installed', expectedVersion: 42 } }]) await assert.rejects(resolveInstalledPolicy(p, { home, env: {}, discover: async () => found }));
  // A different installed version is reported, never refused: runtime failures
  // must surface as their own explicit control/capability errors.
  const newer = await resolveInstalledPolicy(policy, { home, env: {}, discover: async () => ({ ...found, version: '0.3.0' }) });
  assert.equal(newer.launch.runtimeVersion, '0.3.0');
  assert.match(newer.launch.versionNote, /expected 0\.3\.0-rc\.1/i);
  const untracked = await resolveInstalledPolicy({ ...policy, runtime: { mode: 'installed' } }, { home, env: {}, discover: async () => found });
  assert.equal(untracked.launch.runtimeVersion, '0.3.0-rc.1');
  assert.equal(untracked.launch.versionNote, undefined);
  const v1 = { schemaVersion: 1, launch: { env: { fixture: true } } };
  assert.deepEqual(await resolveInstalledPolicy(v1), v1);
});
