import { launchEnvironment, systemKeys } from '../collab-core/launch-environment.mjs';
import { execFile as nodeExecFile } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { posix, win32 } from 'node:path';

const PACKAGE = '@deepseek-ai/dsh';
const MAX_MANIFEST_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 5000;
const MAX_PROBE_BYTES = 4096;
const fail = (code, message) => Object.assign(new Error(message), { code: `DSH_ACP_RUNTIME_${code}` });
const versionValid = value => typeof value === 'string' && value.length <= 128 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value);
const asarPath = value => /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(value);

// This fixed program reads two installation-owned paths only. It never imports the
// CLI, starts DSH, scans profiles, or reads credentials. Do not accept caller code.
const ASAR_PROBE = `
try {
  if (!process.versions.electron) throw Error();
  const fs = require('node:fs'), path = require('node:path');
  const root = process.argv[1];
  if (!fs.statSync(path.join(root, 'lib', 'bin.js')).isFile()) throw Error();
  const fd = fs.openSync(path.join(root, 'package.json'), 'r');
  let text;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > ${MAX_MANIFEST_BYTES}) throw Error();
    const buffer = Buffer.alloc(${MAX_MANIFEST_BYTES + 1});
    let used = 0, count;
    while (used < buffer.length && (count = fs.readSync(fd, buffer, used, buffer.length - used, null)) > 0) used += count;
    if (used > ${MAX_MANIFEST_BYTES}) throw Error();
    text = buffer.subarray(0, used).toString('utf8');
  } finally { fs.closeSync(fd); }
  const metadata = JSON.parse(text);
  if (metadata.name !== '${PACKAGE}' || typeof metadata.version !== 'string' || metadata.version.length > 128) throw Error();
  process.stdout.write(JSON.stringify({ name: metadata.name, version: metadata.version }));
} catch { process.exitCode = 1; }
`;

async function probeAsarInstallation({ executable, installDir, env, execFile }) {
  const stdout = await new Promise((resolve, reject) => {
    try {
      execFile(executable, ['-e', ASAR_PROBE, '--', installDir], {
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, timeout: PROBE_TIMEOUT_MS, maxBuffer: MAX_PROBE_BYTES,
        encoding: 'utf8', windowsHide: true, shell: false,
      }, (error, output) => error ? reject(fail('PROBE_FAILED', 'Installed runtime verification failed; no DSH process was started.')) : resolve(output));
    } catch { reject(fail('PROBE_FAILED', 'Installed runtime verification could not start.')); }
  });
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > MAX_PROBE_BYTES) throw fail('PROBE_FAILED', 'Invalid installed runtime verification output.');
  try {
    const value = JSON.parse(stdout);
    if (!value || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'name,version') throw Error();
    return value;
  } catch { throw fail('PROBE_FAILED', 'Invalid installed runtime verification output.'); }
}

async function readManifest(fs, file) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw Error();
    const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > MAX_MANIFEST_BYTES) throw Error();
    return JSON.parse(buffer.subarray(0, used).toString('utf8'));
  } finally { await handle.close(); }
}

/** Discover and verify an existing installation, never install or launch DSH.
 * env is operator/host-owned, not model tool input. Both trusted DSH variables
 * must be supplied together; only Windows has a fixed-path fallback. There is no
 * PATH search. ASAR requires explicit probeAsar:true (a bounded Electron -e read).
 * Every successful result is verified; an unprobed ASAR throws PROBE_REQUIRED.
 * fs and execFile are constructor-owned dependencies for side-effect-free tests.
 */
export async function discoverInstalledRuntime({ env = process.env, platform = process.platform, probeAsar = false, fs = nodeFs, execFile = nodeExecFile } = {}) {
  if (!env || typeof env !== 'object' || Array.isArray(env) || typeof probeAsar !== 'boolean' || typeof platform !== 'string') throw fail('INVALID_CONFIG', 'Invalid runtime discovery configuration.');
  const pathsEnv = launchEnvironment(env, ['DSH_NODE_EXECUTABLE','DSH_INSTALL_DIR','LOCALAPPDATA'], platform);
  const paths = platform === 'win32' ? win32 : posix;
  const validPath = value => typeof value === 'string' && value.length <= 32768 && !value.includes('\0') && paths.isAbsolute(value);
  let executable, installDir;
  const explicit = pathsEnv.DSH_NODE_EXECUTABLE !== undefined || pathsEnv.DSH_INSTALL_DIR !== undefined;
  if (explicit) {
    if (!validPath(pathsEnv.DSH_NODE_EXECUTABLE) || !validPath(pathsEnv.DSH_INSTALL_DIR)) throw fail('INVALID_CONFIG', 'Both trusted DSH runtime paths must be absolute.');
    executable = paths.normalize(pathsEnv.DSH_NODE_EXECUTABLE); installDir = paths.normalize(pathsEnv.DSH_INSTALL_DIR);
  } else {
    if (platform !== 'win32' || !validPath(pathsEnv.LOCALAPPDATA)) throw fail('NOT_FOUND', 'Supply trusted DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR; no installation search was attempted.');
    const base = paths.join(pathsEnv.LOCALAPPDATA, 'Programs', 'DeepSeek Harness');
    executable = paths.join(base, 'DeepSeek Harness.exe');
    installDir = paths.join(base, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  }
  try {
    executable = await fs.realpath(executable);
    if (!validPath(executable) || !(await fs.stat(executable)).isFile()) throw Error();
  } catch { throw fail('NOT_FOUND', 'The selected DSH executable is unavailable; no fallback was attempted.'); }
  let metadata, cliPath = paths.join(installDir, 'lib', 'bin.js');
  if (asarPath(installDir)) {
    if (!probeAsar) throw fail('PROBE_REQUIRED', 'ASAR installation requires explicit probeAsar:true for bounded metadata verification.');
    const probe = launchEnvironment(env, systemKeys, platform);
    for (const key of Object.keys(probe)) if (typeof probe[key] !== 'string' || probe[key].includes('\0')) delete probe[key];
    metadata = await probeAsarInstallation({ executable, installDir, env:probe, execFile });
  } else {
    try {
      installDir = await fs.realpath(installDir);
      cliPath = await fs.realpath(paths.join(installDir, 'lib', 'bin.js'));
      if (!(await fs.stat(installDir)).isDirectory() || !(await fs.stat(cliPath)).isFile()) throw Error();
      metadata = await readManifest(fs, paths.join(installDir, 'package.json'));
    } catch { throw fail('INVALID_INSTALLATION', 'The selected DSH CLI entry or package metadata is invalid.'); }
  }
  if (metadata?.name !== PACKAGE || !versionValid(metadata.version)) throw fail('INVALID_INSTALLATION', 'The selected package is not a verified version of @deepseek-ai/dsh.');
  return { executable, cliPath, version: metadata.version };
}
