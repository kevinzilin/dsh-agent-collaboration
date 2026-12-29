import { launchEnvironment } from '../collab-core/launch-environment.mjs';
import { readFileSync, statSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CODEX_ACP_VERSION = '2.13.0';
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const fail = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
function absolute(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !isAbsolute(value)) {
    throw fail('RUNTIME_PATH_INVALID', `${label} must be an absolute filesystem path`);
  }
  return value;
}
function file(value, label) {
  try { if (statSync(value).isFile()) return realpathSync(value); } catch (cause) {
    throw fail('DEPENDENCY_MISSING', `${label} is missing; install the release dependencies or set its documented explicit path`, cause);
  }
  throw fail('RUNTIME_PATH_INVALID', `${label} must name a regular file`);
}
function compatible(value, version) {
  if (typeof value !== 'string') return false;
  const match = /^(0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.exec(value);
  return match?.[1] === version.split('.')[0] && !match[2]?.split('.').some(id => /^0\d+$/.test(id));
}
function packageAt(directory, name, version) {
  const manifestPath = file(join(directory, 'package.json'), name === '@openai/codex' ? 'Codex npm package (check DSH_CODEX_PACKAGE_DIR or CODEX_PATH)' : name);
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); }
  catch (cause) { throw fail('RUNTIME_PACKAGE_INVALID', `${name} package.json is invalid`, cause); }
  if (manifest?.name !== name) throw fail('RUNTIME_PACKAGE_INVALID', `Expected package ${name}`);
  if (version && !compatible(manifest.version, version)) throw fail('RUNTIME_VERSION_UNSUPPORTED', `${name} ${version.split('.')[0]}.x is required; found ${manifest.version}`);
  return { directory: dirname(manifestPath), manifest };
}
function selectedPackage(name, version, envKey, { env = process.env, root = repositoryRoot, platform } = {}) {
  env = launchEnvironment(env, [envKey], platform);
  // Do not search cwd, PATH, npm global prefixes or ancestor projects. Symlinked
  // package-manager entries in this release's node_modules are supported.
  const directory = env[envKey] === undefined
    ? join(absolute(root, 'release root'), 'node_modules', ...name.split('/'))
    : absolute(env[envKey], envKey);
  return packageAt(directory, name, version);
}
export function resolveAgyLaunchPath({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  const { DSH_AGY_PATH, LOCALAPPDATA } = launchEnvironment(env, ['DSH_AGY_PATH', 'LOCALAPPDATA'], platform);
  function executable(path, allowCmd = false) {
    const valid = name => /^agy(?:\.exe)?$/i.test(name) || (allowCmd && /^agy\.cmd$/i.test(name));
    const check = value => {
      if (!valid(basename(value))) throw fail('RUNTIME_PATH_INVALID', 'Expected the Antigravity CLI executable');
      return value;
    };
    const candidate = check(absolute(path, 'Antigravity CLI'));
    return check(file(candidate, 'Antigravity CLI'));
  }
  if (DSH_AGY_PATH !== undefined) return executable(DSH_AGY_PATH);

  let agent;
  try {
    const config = join(absolute(home, 'home'), '.acpx', 'config.json');
    agent = JSON.parse(readFileSync(config, 'utf8'))?.agents?.antigravity;
  } catch (cause) {
    if (cause.code !== 'ENOENT') throw fail('RUNTIME_PATH_INVALID', 'Cannot read Antigravity configuration', cause);
  }
  if (agent?.command !== undefined) {
    // Extract a single path, optionally quoted and followed by the fixed ACP verb.
    const match = typeof agent.command === 'string' && /^(?:"([^"\r\n]+)"|([^"\r\n]+?))(?: +acp)?$/.exec(agent.command);
    return executable(match?.[1] ?? match?.[2]);
  }
  // Existing standalone installations store the same launch as two arguments.
  if (agent?.argv !== undefined) {
    const { argv } = agent;
    if (!Array.isArray(argv) || argv.length !== 2 || argv[1] !== 'acp')
      throw fail('RUNTIME_PATH_INVALID', 'Invalid Antigravity arguments');
    return executable(argv[0]);
  }
  if (platform === 'win32' && LOCALAPPDATA) {
    const bin = join(absolute(LOCALAPPDATA, 'LOCALAPPDATA'), 'Programs', 'Antigravity', 'bin');
    for (const name of ['agy.exe', 'agy.cmd']) {
      const path = join(bin, name);
      if (statSync(path, { throwIfNoEntry: false })) return executable(path, true);
    }
  }
  throw fail('DEPENDENCY_MISSING', 'Set DSH_AGY_PATH to the installed Antigravity CLI');
}

const targets = {
  'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl',
  'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc',
};
export function resolveCodexLaunchPaths(options = {}) {
  const { platform = process.platform, arch = process.arch } = options;
  const env = launchEnvironment(options.env ?? process.env, ['CODEX_PATH','DSH_CODEX_PACKAGE_DIR','APPDATA'], platform);
  const adapter = selectedPackage('@agentclientprotocol/codex-acp', CODEX_ACP_VERSION, 'DSH_CODEX_ACP_PACKAGE_DIR', options);
  const adapterUrl = pathToFileURL(file(join(adapter.directory, 'dist/index.js'), 'codex-acp adapter')).href;
  if (env.CODEX_PATH !== undefined) return { adapterUrl, codexPath: file(absolute(env.CODEX_PATH, 'CODEX_PATH'), 'CODEX_PATH') };
  const target = targets[`${platform}-${arch}`];
  if (!target) throw fail('RUNTIME_PLATFORM_UNSUPPORTED', `No packaged Codex binary for ${platform}/${arch}; set CODEX_PATH explicitly`);
  // Resolve only the operator's install. Node module lookup can escape into a
  // parent project or the adapter's build-time dependencies.
  const root = env.DSH_CODEX_PACKAGE_DIR ?? (platform === 'win32' && env.APPDATA
    ? join(absolute(env.APPDATA, 'APPDATA'), 'npm/node_modules/@openai/codex') : undefined);
  if (root === undefined) throw fail('DEPENDENCY_MISSING', 'Set CODEX_PATH or DSH_CODEX_PACKAGE_DIR to the installed Codex CLI');
  const pkg = packageAt(absolute(root, 'DSH_CODEX_PACKAGE_DIR'), '@openai/codex');
  const platformName = '@openai/codex-' + platform + '-' + arch;
  // npm installs the platform binary as an alias of @openai/codex.
  // Older packages contain vendor directly.
  const binary = pkg.manifest.optionalDependencies?.[platformName]
    ? packageAt(join(pkg.directory, 'node_modules', platformName), '@openai/codex')
    : pkg;
  const codexPath = file(join(binary.directory, 'vendor', target, 'bin', platform === 'win32' ? 'codex.exe' : 'codex'), 'Installed Codex CLI (check DSH_CODEX_PACKAGE_DIR or CODEX_PATH)');
  return { adapterUrl, codexPath, codexVersion: binary.manifest.version };
}
