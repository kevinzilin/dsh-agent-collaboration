import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeWorkspace, canonicalDirectory, validateWorkspacePolicy } from './workspace-policy.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workspaces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['project', 'project/sub', 'project-other', 'outside']) await mkdir(join(root, name), { recursive: true });
  return root;
}
test('v1 exact scope stays exact; v2 roots use physical path boundaries', async t => {
  const root = await fixture(t), project = join(root, 'project');
  const v1 = { schemaVersion: 1, approved: true, allowedWorkspaces: [project] };
  assert.equal(await authorizeWorkspace(v1, project), await canonicalDirectory(project));
  await assert.rejects(authorizeWorkspace(v1, join(project, 'sub')), { code: 'DSH_ACP_POLICY_DENIED' });
  const v2 = { schemaVersion: 2, approved: true, workspacePolicy: { mode: 'roots', paths: [project] } };
  assert.equal(await authorizeWorkspace(v2, join(project, 'sub')), await canonicalDirectory(join(project, 'sub')));
  await assert.rejects(authorizeWorkspace(v2, join(root, 'project-other')), { code: 'DSH_ACP_POLICY_DENIED' });
  await symlink(join(root, 'outside'), join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(authorizeWorkspace(v2, join(project, 'escape')), { code: 'DSH_ACP_POLICY_DENIED' });
});
test('explicit-cwd requires approved policy, existing directory and caller supplied path', async t => {
  const root = await fixture(t);
  const policy = { schemaVersion: 2, approved: true, workspacePolicy: { mode: 'explicit-cwd' } };
  assert.equal(await authorizeWorkspace(policy, join(root, 'outside')), await canonicalDirectory(join(root, 'outside')));
  await assert.rejects(authorizeWorkspace({ ...policy, approved: false }, root), { code: 'DSH_ACP_POLICY_DENIED' });
  await writeFile(join(root, 'file'), 'fixture');
  for (const bad of [undefined, '.', join(root, 'missing'), join(root, 'file')]) await assert.rejects(authorizeWorkspace(policy, bad), { code: 'DSH_ACP_INVALID_INPUT' });
});
test('no implicit dynamic scope or injected workspace policy fields', () => {
  for (const workspacePolicy of [undefined, { mode: 'all' }, { mode: 'explicit-cwd', paths: [] }, { mode: 'exact', paths: [] }, { mode: 'roots', paths: ['.'] }, { mode: 'explicit-cwd', approved: true }]) {
    assert.throws(() => validateWorkspacePolicy({ schemaVersion: 2, workspacePolicy }), { code: 'DSH_ACP_CONFIG_INVALID' });
  }
});

test('transient directory I/O failure blocks access without declaring the project nonexistent', async t => {
  const { default: fs } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const method = t.mock.method(fs,'realpath',async () => { throw Object.assign(new Error('sensitive path'), {code:'EIO'}); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(canonicalDirectory(tmpdir()), error => {
      assert.equal(error.code, 'DSH_ACP_WORKSPACE_UNAVAILABLE');
      assert.doesNotMatch(error.message, /sensitive path/);
      return true;
    });
  } finally {
    method.mock.restore();
    syncBuiltinESMExports();
  }
});
