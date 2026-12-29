import { inheritedEnvironment, profileKeys, systemKeys } from '../../integrations/collab-core/launch-environment.mjs';
import { RUNTIME_ERROR_CODES } from '../../integrations/collab-core/error-codes.mjs';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bindRuntimeModule } from '../../integrations/collaboration-mcp-core/runtime-module.mjs';

// Both approved Codex launchers share the same resolver. Antigravity does not need it.
const paths = import('../../integrations/acpx/runtime-paths.mjs');
const acpxRuntime = await bindRuntimeModule(paths, ['resolveAcpxPaths']);
const codexRuntime = await bindRuntimeModule(paths, ['resolveCodexLaunchPaths']);
export const resolveAcpxPaths = () => acpxRuntime().resolveAcpxPaths();

const executeFile = promisify(execFile);
const releaseFile = path => fileURLToPath(new URL(path, import.meta.url));
export const noMcp = releaseFile('../../integrations/acpx/no-mcp.json');
const codexLauncher = releaseFile('../../integrations/acpx/codex-launch.mjs');
const localLauncher = releaseFile('../../.local-runtime/codex-launch.mjs');
const unchecked = () => ({ status: 'unchecked', code: 'EXTERNAL_PROBE_UNAVAILABLE', checkedAt: new Date().toISOString() });
const rejected = () => ({ status: 'runtime-error', code: 'EXTERNAL_LAUNCH_UNAVAILABLE', checkedAt: new Date().toISOString(), promptSubmitted: false });
// Only trust rejections created here, not an arbitrary error.details from an
// adapter. The Codex → Antigravity pre-binding guard wraps a second runner check.
const launchRejections = new WeakSet();

// This is the same guard used by ensure, send, configuration and discovery.
// ACPX merges project overrides over the global launcher. Never accept those,
// custom auth/policy or project-provided MCP servers as a protected launch.
export async function protectedConfig({ backend, cwd }, execute, node = process.execPath) {
  const run = execute ?? (argv => readConfig(node, argv, {}));
  const { rows } = await run(['--cwd', cwd, '--format', 'json', '--mcp-config', noMcp, 'config', 'show']);
  const cfg = rows.length === 1 ? rows[0] : null;
  const argv = cfg?.agents?.[backend]?.argv;
  if (cfg?.loaded?.global !== true || cfg.loaded.project !== false || cfg.paths?.mcp !== noMcp ||
      !Array.isArray(cfg.authMethods) || cfg.authMethods.length || cfg.permissionPolicy || !Array.isArray(argv) || argv.length !== 2 ||
      (backend === 'codex' ? argv[0] !== node || ![codexLauncher, localLauncher].includes(argv[1]) :
        backend !== 'antigravity' || typeof argv[0] !== 'string' || !isAbsolute(argv[0]) || !/^agy(?:\.exe)?$/i.test(basename(argv[0])) || argv[1] !== 'acp')) {
    throw Object.assign(new Error('Delegation requires an approved global launcher, without project overrides or custom auth/policy'), { code: 'CONFIGURATION_MISMATCH' });
  }
  return cfg;
}

async function readConfig(node, argv, deps) {
  // Only the pinned release CLI runs. The workspace is data (--cwd), never
  // the process directory or a module lookup root. No NODE_OPTIONS, NODE_PATH,
  // shell, project executable, provider keys, agent, session or prompt.
  const { cli, directory } = (deps.resolveAcpxPaths ?? resolveAcpxPaths)();
  const keys = [...systemKeys, ...profileKeys];
  const env = { ...inheritedEnvironment(process.env, keys), ELECTRON_RUN_AS_NODE: '1' };
  const { stdout } = await (deps.executeFile ?? executeFile)(node, [cli, ...argv], {
    cwd: directory, env, windowsHide: true, shell: false, timeout: 10000, maxBuffer: 1024 * 1024,
  });
  return { rows: [JSON.parse(stdout)] };
}

async function requireFile(path, mode) {
  if (!(await stat(path)).isFile()) throw new Error('Not a regular launch file');
  await access(path, mode);
}

async function admission({ backend, cwd }, deps) {
  // DSH can use a separate Node/Electron worker. The executable is supplied
  // by its trusted host configuration, never by the MCP input or project.
  const node = deps.node ?? process.execPath;
  if (typeof node !== 'string' || !isAbsolute(node)) throw new Error('Invalid worker executable');
  if (!['codex', 'antigravity'].includes(backend) || typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') ||
      !(await stat(cwd)).isDirectory()) throw new Error('Invalid workspace');
  await access(cwd, constants.R_OK | constants.X_OK);
  const empty = JSON.parse(await readFile(noMcp, 'utf8'));
  if (!Array.isArray(empty?.mcpServers) || empty.mcpServers.length || Object.keys(empty).length !== 1) throw new Error('Invalid MCP isolation');
  const cfg = await protectedConfig({ backend, cwd }, argv => readConfig(node, argv, deps), node);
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
    if (input.signal?.aborted) throw Object.assign(new Error('Operation aborted before CLI admission'), { code: 'ABORTED', beforeLaunch:true });
    const workspaceHealth = rejected();
    const code = error?.code === 'CONFIGURATION_MISMATCH' || RUNTIME_ERROR_CODES.includes(error?.code) ? error.code : workspaceHealth.code;
    const failure = Object.assign(new Error('Protected external launch unavailable'), { code, details: { workspaceHealth } });
    launchRejections.add(failure);
    throw failure;
  }
  if (input.signal?.aborted) throw Object.assign(new Error('Operation aborted before CLI admission'), { code: 'ABORTED', beforeLaunch:true });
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
