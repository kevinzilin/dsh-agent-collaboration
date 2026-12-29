import { launchEnvironment, systemKeys } from '../collab-core/launch-environment.mjs';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const MAX_BYTES = 256 * 1024;
const reservedEnv = new Set([...systemKeys, 'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE',
  'CODEX_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].map(key => key.toUpperCase()));
const forbiddenKey = /^(?:__proto__|prototype|constructor|headers|apiKey|apiKeyEnv|baseURL)$/i;
const fail = (code, reason) => Object.assign(new Error(`Provider overlay verification failed (${code}): ${reason}; contents withheld.`), { code: `DSH_ACP_PROVIDER_PATCH_${code}` });
// Only schema literals and numeric positions belong in diagnostics, never user-supplied keys.
function invalid(field) { throw fail('INVALID_DOCUMENT', field); }
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) && !/^\s*(?:!!?js\b|!<|\$\{)/iu.test(value);

function keys(value, path, required, optional = []) {
  if (!plain(value)) invalid(`${path}: expected object`);
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(`${path}.${key}: missing`);
  if (Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) invalid(`${path}: unsupported field`);
}

function compatValid(compat, path) {
  if (compat === undefined) return;
  if (!plain(compat)) invalid(path);
  for (const [key, value] of Object.entries(compat)) {
    if (!text(key) || forbiddenKey.test(key)) invalid(`${path}: forbidden key`);
    if (typeof value !== 'boolean' && !Number.isFinite(value) && !text(value, 4096)) invalid(`${path}: expected safe scalar`);
  }
}

function modelValid(model, path) {
  keys(model, path, ['id'], ['name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat']);
  compatValid(model.compat, `${path}.compat`);
  if (!text(model.id)) invalid(`${path}.id`);
  if (model.name !== undefined && !text(model.name)) invalid(`${path}.name`);
  for (const key of ['contextWindow', 'maxTokens']) {
    if (model[key] !== undefined && (!Number.isSafeInteger(model[key]) || model[key] <= 0)) invalid(`${path}.${key}`);
  }
  const { input, reasoningEfforts } = model;
  if (input !== undefined && (!Array.isArray(input) || input.length > 2 || input.some(value => !['text', 'image'].includes(value)) || new Set(input).size !== input.length)) invalid(`${path}.input`);
  if (reasoningEfforts === undefined || reasoningEfforts === false) return;
  if (!plain(reasoningEfforts) || !Object.keys(reasoningEfforts).length) invalid(`${path}.reasoningEfforts`);
  for (const [effort, wire] of Object.entries(reasoningEfforts)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(effort) || forbiddenKey.test(effort)) invalid(`${path}.reasoningEfforts: invalid key`);
    if (effort === 'off' && wire === null) continue;
    if (typeof wire !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(wire)) invalid(`${path}.reasoningEfforts: invalid value`);
  }
}

export function validate(document) {
  if (!Array.isArray(document) || document.length !== 1) invalid('expected one plugin');
  const [row] = document;
  keys(row, 'plugin', ['id', 'name', 'config']);
  if (row.id !== 'llm-pi-ai' || row.name !== '@deepseek-ai/dsh-llm-pi-ai') invalid('plugin.id or plugin.name');
  keys(row.config, 'config', ['providers']);
  const providers = row.config.providers;
  if (!plain(providers)) invalid('providers: expected object');
  const names = Object.keys(providers);
  if (!names.length || names.length > 64) invalid('providers: expected 1..64 entries');
  const credentialEnv = new Set();
  const routeHashes = [];
  for (const [index, name] of names.entries()) {
    const path = `providers[${index}]`;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) || forbiddenKey.test(name)) invalid(`${path}: invalid name`);
    const provider = providers[name];
    keys(provider, path, ['apiKeyEnv', 'api', 'baseURL', 'models'], ['displayName', 'compat']);
    const { apiKeyEnv, api, baseURL, models } = provider;
    if (provider.displayName !== undefined && !text(provider.displayName)) invalid(`${path}.displayName`);
    if (typeof apiKeyEnv !== 'string' || !/^[A-Z][A-Z0-9_]{1,127}$/.test(apiKeyEnv) || reservedEnv.has(apiKeyEnv) ||
        /^(?:DSH_|LD_|DYLD_|PYTHON|NPM_)/.test(apiKeyEnv)) invalid(`${path}.apiKeyEnv: invalid or reserved`);
    if (typeof api !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(api)) invalid(`${path}.api`);
    if (!text(baseURL, 2048) || /[?#\\\s]/u.test(baseURL) || !/^https?:\/\//u.test(baseURL) || !URL.canParse(baseURL)) invalid(`${path}.baseURL`);
    const url = new URL(baseURL);
    if (!url.hostname || url.username || url.password || url.search || url.hash) invalid(`${path}.baseURL`);
    compatValid(provider.compat, `${path}.compat`);
    if (!Array.isArray(models) || !models.length || models.length > 100) invalid(`${path}.models: expected 1..100 entries`);
    const ids = new Set();
    for (const [i, model] of models.entries()) {
      modelValid(model, `${path}.models[${i}]`);
      if (ids.has(model.id)) invalid(`${path}.models[${i}].id: duplicate`);
      ids.add(model.id);
    }
    credentialEnv.add(apiKeyEnv);
    // Pin existing destinations without freezing the model catalog or the patch file.
    routeHashes.push(digest(JSON.stringify([name, api, baseURL, apiKeyEnv])));
  }
  return { apiKeyEnv: [...credentialEnv].sort(), routeHashes: routeHashes.sort() };
}

/** Verify an operator-owned JSON launch overlay without resolving credentials.
 * The CLI reopens the path; recheck immediately before launch.
 */
export async function verifyProviderPatch(options) {
  if (!plain(options) || Object.keys(options).some(key => !['path', 'sha256'].includes(key))) throw fail('INVALID_CONFIG', 'expected path and sha256');
  const { path, sha256 } = options;
  if (typeof path !== 'string' || path.length > 32768 || path.includes('\0') || !isAbsolute(path)) throw fail('INVALID_CONFIG', 'expected absolute path');
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw fail('INVALID_CONFIG', 'invalid sha256');
  const bytes = await readPatch(path);
  if (digest(bytes) !== sha256) throw fail('HASH_MISMATCH', 'file digest differs');
  let document;
  try { document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw fail('INVALID_DOCUMENT', 'invalid UTF-8 or JSON'); }
  return { path, sha256, ...validate(document) };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function readPatch(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw Error();
    const bytes = await readFile(path);
    if (bytes.length > MAX_BYTES) throw Error();
    return bytes;
  } catch { throw fail('UNREADABLE', 'expected a readable regular file up to 256 KiB'); }
}

// Run the installed YAML reader without mounting desktop plugins, resolving
// credentials or evaluating Cordis expressions. Only validated metadata exits.
const reader = fileURLToPath(new URL('./desktop-providers.mjs', import.meta.url));
export async function desktopProviders(home, runtime, previous) {
  const path = join(home, 'profiles', 'desktop', 'cordis.patch.yml');
  const bytes = await readPatch(path);
  const sha256 = digest(bytes);
  if (previous?.sha256 === sha256) return previous;
  const env = { ...launchEnvironment(process.env, systemKeys), ELECTRON_RUN_AS_NODE: '1' };
  try {
    const task = promisify(execFile)(runtime.executable, [reader, runtime.cliPath], {
      env, cwd: home, windowsHide: true, timeout: 10000, maxBuffer: MAX_BYTES,
    });
    task.child.stdin.on('error', () => {}).end(bytes);
    const { stdout } = await task;
    return { sha256, ...JSON.parse(stdout) };
  } catch { throw fail('INVALID_DOCUMENT', 'desktop provider reader failed'); }
}
