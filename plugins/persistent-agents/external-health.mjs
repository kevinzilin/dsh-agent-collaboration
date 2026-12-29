import { RUNTIME_ERROR_CODES } from '../../integrations/collab-core/error-codes.mjs';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindRuntimeModule } from '../../integrations/collaboration-mcp-core/runtime-module.mjs';

const paths = import('../../integrations/acpx/runtime-paths.mjs');
const agyRuntime = await bindRuntimeModule(paths, ['resolveAgyLaunchPath']);
const codexRuntime = await bindRuntimeModule(paths, ['resolveCodexLaunchPaths']);

const releaseFile = path => fileURLToPath(new URL(path, import.meta.url));
export const noMcp = releaseFile('../../integrations/acpx/no-mcp.json');
const codexLauncher = releaseFile('../../integrations/acpx/codex-launch.mjs');
const unchecked = () => ({ status: 'unchecked', code: 'EXTERNAL_PROBE_UNAVAILABLE', checkedAt: new Date().toISOString() });
const rejected = () => ({ status: 'runtime-error', code: 'EXTERNAL_LAUNCH_UNAVAILABLE', checkedAt: new Date().toISOString(), promptSubmitted: false });
// Only trust rejections created here, not an arbitrary error.details from an
// adapter. The Codex → Antigravity pre-binding guard wraps a second runner check.
const launchRejections = new WeakSet();

// Resolve only the requested backend. A missing second installation must not
// block the first, and the workspace is never a source of launch configuration.
export async function protectedConfig({ backend }, deps = {}) {
  const valid = path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0');
  if (backend === 'codex') {
    const node = deps.node ?? process.execPath;
    const launcher = deps.codexLauncher ?? codexLauncher;
    // The current host may itself be an Electron application.
    const trustedNode = valid(node) && (node === process.execPath || /^(?:node|electron)(?:\.exe)?$/i.test(basename(node)));
    if (trustedNode && valid(launcher) && basename(launcher) === 'codex-launch.mjs')
      return { agents: { codex: { argv: [node, launcher] } } };
  } else if (backend === 'antigravity') {
    const agy = await (deps.resolveAgyLaunchPath ?? agyRuntime().resolveAgyLaunchPath)();
    if (valid(agy) && (/^agy(?:\.exe)?$/i.test(basename(agy)) ||
        (process.platform === 'win32' && !deps.resolveAgyLaunchPath && /^agy\.cmd$/i.test(basename(agy)))))
      return { agents: { antigravity: { argv: [agy, 'acp'] } } };
  }
  throw Object.assign(new Error('Invalid protected launcher'), { code: 'CONFIGURATION_MISMATCH' });
}

async function requireFile(path, mode) {
  if (!(await stat(path)).isFile()) throw new Error('Not a regular launch file');
  await access(path, mode);
}

async function admission({ backend, cwd }, deps) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') ||
      !(await stat(cwd)).isDirectory()) throw new Error('Invalid workspace');
  await access(cwd, constants.R_OK | constants.X_OK);
  const empty = JSON.parse(await readFile(noMcp, 'utf8'));
  if (!Array.isArray(empty?.mcpServers) || empty.mcpServers.length || Object.keys(empty).length !== 1) throw new Error('Invalid MCP isolation');
  const cfg = await protectedConfig({ backend, cwd }, deps);
  const [executable, launcher] = cfg.agents[backend].argv;
  await requireFile(executable, constants.X_OK);
  if (backend === 'codex') {
    await requireFile(launcher, constants.R_OK);
    const { codexPath } = (deps.resolveCodexLaunchPaths ?? codexRuntime().resolveCodexLaunchPaths)();
    await access(codexPath, constants.X_OK); // Resolver already verified a regular file.
  }
  return cfg;
}

// No same-session, model-free workspace probe is available for these targets.
// The manual API deliberately returns neither launcher configuration nor errors.
export async function checkExternalWorkspace(input, deps = {}) {
  try { await admission(input, deps); return unchecked(); }
  catch { return rejected(); }
}

// Keep the rejection boundary *before* any binding, ensure or prompt. A later
// failure (including a queue disconnect) is never proof of non-submission.
export async function withExternalLaunch(input, perform, deps = {}) {
  let cfg;
  try { cfg = await admission(input, deps); }
  catch (error) {
    if (input.signal?.aborted) throw Object.assign(new Error('Operation aborted before launch admission'), { code: 'ABORTED', beforeLaunch:true });
    const workspaceHealth = rejected();
    const code = error?.code === 'CONFIGURATION_MISMATCH' || RUNTIME_ERROR_CODES.includes(error?.code) ? error.code : workspaceHealth.code;
    const failure = Object.assign(new Error('Protected external launch unavailable'), { code, details: { workspaceHealth } });
    launchRejections.add(failure);
    throw failure;
  }
  if (input.signal?.aborted) throw Object.assign(new Error('Operation aborted before launch admission'), { code: 'ABORTED', beforeLaunch:true });
  const workspaceHealth = unchecked();
  try {
    const result = await perform(cfg);
    return result && typeof result === 'object' ? { ...result, workspaceHealth } : result;
  } catch (error) {
    // Preserve the original queue, cleanup, cancellation and configuration evidence.
    if (!error || typeof error !== 'object' || launchRejections.has(error)) throw error;
    const details = { ...error.details, workspaceHealth };
    if (!Reflect.set(error, 'details', details)) {
      // Frozen errors must not mask queue/cleanup evidence with a TypeError.
      const descriptors = Object.getOwnPropertyDescriptors(error);
      descriptors.details = { value: details, writable: true, enumerable: true, configurable: true };
      throw Object.create(Object.getPrototypeOf(error), descriptors);
    }
    throw error;
  }
}
