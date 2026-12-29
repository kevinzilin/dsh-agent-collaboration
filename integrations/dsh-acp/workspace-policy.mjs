import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fault } from './errors.mjs';

export function validateWorkspacePolicy(config) {
  const policy = config.schemaVersion === 1 ? { mode: 'exact', paths: config.allowedWorkspaces } : config.workspacePolicy;
  if (!policy || !['exact', 'roots', 'explicit-cwd'].includes(policy.mode) || Object.keys(policy).some(k => !['mode', 'paths'].includes(k))) throw fault('DSH_ACP_CONFIG_INVALID', 'An explicit workspace authorization rule is required.');
  if (policy.mode === 'explicit-cwd') {
    if (policy.paths !== undefined) throw fault('DSH_ACP_CONFIG_INVALID', 'Dynamic workspace authorization does not take paths.');
  } else if (!Array.isArray(policy.paths) || !policy.paths.length || policy.paths.length > 128 || policy.paths.some(p => typeof p !== 'string' || !isAbsolute(p) || p.includes('\0'))) throw fault('DSH_ACP_CONFIG_INVALID', 'Workspace authorization paths must be absolute.');
  return structuredClone(policy);
}

export async function canonicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw fault('DSH_ACP_INVALID_INPUT', 'The caller must supply its actual absolute project directory.');
  let resolved, directory;
  try {
    resolved = await realpath(path);
    directory = (await stat(resolved)).isDirectory();
  } catch (error) {
    if (!['ENOENT','ENOTDIR'].includes(error.code)) {
      throw fault('DSH_ACP_WORKSPACE_UNAVAILABLE', 'The project directory could not be checked.');
    }
  }
  if (!directory) throw fault('DSH_ACP_INVALID_INPUT', 'The requested project must be an existing directory.');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function authorizeWorkspace(config, requested) {
  if (config.approved !== true) throw fault('DSH_ACP_POLICY_DENIED', 'Workspace policy has not been approved by the operator.');
  const policy = validateWorkspacePolicy(config);
  const cwd = await canonicalDirectory(requested);
  if (policy.mode === 'explicit-cwd') return cwd;
  const roots = await Promise.all(policy.paths.map(canonicalDirectory));
  const allowed = roots.some(root => {
    if (cwd === root) return true;
    if (policy.mode !== 'roots') return false;
    const rel = relative(root, cwd);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
  });
  if (!allowed) throw fault('DSH_ACP_POLICY_DENIED', 'Requested workspace is outside the operator-approved scope.');
  return cwd;
}
