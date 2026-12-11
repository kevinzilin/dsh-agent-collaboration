import { readFileSync, statSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ACPX_VERSION = '0.23.0';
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
function packageAt(directory, name, version) {
  const manifestPath = file(join(directory, 'package.json'), name);
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); }
  catch (cause) { throw fail('RUNTIME_PACKAGE_INVALID', `${name} package.json is invalid`, cause); }
  if (manifest.name !== name) throw fail('RUNTIME_PACKAGE_INVALID', `Expected package ${name}`);
  if (version && manifest.version !== version) throw fail('RUNTIME_VERSION_UNSUPPORTED', `${name} ${version} is required; found ${manifest.version}`);
  return { directory: dirname(manifestPath), manifestPath };
}
function selectedPackage(name, version, envKey, { env = process.env, root = repositoryRoot } = {}) {
  // Do not search cwd, PATH, npm global prefixes or ancestor projects. Symlinked
  // package-manager entries in this release's node_modules are supported.
  const directory = env[envKey] === undefined
    ? join(absolute(root, 'release root'), 'node_modules', ...name.split('/'))
    : absolute(env[envKey], envKey);
  return packageAt(directory, name, version);
}
function dependencyFile(anchor, specifier) {
  try { return file(createRequire(anchor).resolve(specifier), specifier); }
  catch (cause) { throw fail('DEPENDENCY_MISSING', `Required dependency ${specifier} is unavailable from the selected package; install its dependencies`, cause); }
}

// Deliberately lazy: importing runners and fixture tests never requires acpx.
export function resolveAcpxPaths(options) {
  const pkg = selectedPackage('acpx', ACPX_VERSION, 'DSH_ACPX_PACKAGE_DIR', options);
  return {
    ...pkg,
    cli: file(join(pkg.directory, 'dist/cli.js'), 'acpx CLI'),
    runtimeUrl: pathToFileURL(file(join(pkg.directory, 'dist/runtime.js'), 'acpx runtime')).href,
  };
}
export function resolveAcpxConfigurePaths(options) {
  const pkg = resolveAcpxPaths(options);
  return {
    engineUrl: pathToFileURL(file(join(pkg.directory, 'dist/queue-owner-runtime-gIOqwtV0.js'), 'acpx 0.23.0 configure engine')).href,
    storageUrl: pathToFileURL(file(join(pkg.directory, 'dist/ipc-CyhxsuDZ.js'), 'acpx 0.23.0 storage')).href,
    // Resolve the exported subpath from acpx, not an assumed nested node_modules:
    // npm may hoist fs-safe and pnpm may link it beside the real package.
    locksUrl: pathToFileURL(dependencyFile(pkg.manifestPath, '@openclaw/fs-safe/file-lock')).href,
  };
}

const targets = {
  'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl',
  'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc',
};
export function resolveCodexLaunchPaths(options = {}) {
  const { env = process.env, platform = process.platform, arch = process.arch } = options;
  const adapter = selectedPackage('@agentclientprotocol/codex-acp', CODEX_ACP_VERSION, 'DSH_CODEX_ACP_PACKAGE_DIR', options);
  const adapterUrl = pathToFileURL(file(join(adapter.directory, 'dist/index.js'), 'codex-acp adapter')).href;
  if (env.CODEX_PATH !== undefined) return { adapterUrl, codexPath: file(absolute(env.CODEX_PATH, 'CODEX_PATH'), 'CODEX_PATH') };
  const target = targets[`${platform}-${arch}`];
  if (!target) throw fail('RUNTIME_PLATFORM_UNSUPPORTED', `No packaged Codex binary for ${platform}/${arch}; set CODEX_PATH explicitly`);
  const codexManifest = dependencyFile(adapter.manifestPath, '@openai/codex/package.json');
  let vendor;
  try { vendor = join(dirname(dependencyFile(codexManifest, `@openai/codex-${platform}-${arch}/package.json`)), 'vendor'); }
  catch (error) {
    // Older Codex packages ship vendor in the package itself. This is a local
    // package layout fallback, never a global executable or PATH fallback.
    if (error.code !== 'DEPENDENCY_MISSING') throw error;
    vendor = join(dirname(codexManifest), 'vendor');
  }
  return { adapterUrl, codexPath: file(join(vendor, target, 'bin', platform === 'win32' ? 'codex.exe' : 'codex'), 'Codex platform binary (install optional dependencies or set CODEX_PATH)') };
}
