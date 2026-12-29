import { launchEnvironment, systemKeys } from '../collab-core/launch-environment.mjs';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const MAX_BYTES = 256 * 1024;
const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);
// Operator-owned pi-ai providers this overlay may declare. Add a route here
// deliberately; unknown provider keys still fail closed.
const CREDENTIALS = new Map([['sub', 'SUB_API_KEY'], ['strata-local', 'STRATA_LOCAL_API_KEY']]);
const COMPAT_KEYS = ['supportsDeveloperRole', 'maxTokensField'];
const MAX_TOKENS_FIELDS = new Set(['max_tokens', 'max_completion_tokens']);
const fail = code => Object.assign(new Error(`Provider overlay verification failed (${code}); contents withheld.`), { code: `DSH_ACP_PROVIDER_PATCH_${code}` });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) && !/^\s*(?:!!?js\b|!<|\$\{)/iu.test(value);

function keys(value, allowed, required = []) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) throw fail('INVALID_DOCUMENT');
}

function safeTree(value, depth = 0) {
  if (depth > 12) throw fail('INVALID_DOCUMENT');
  if (typeof value === 'string') {
    if (!text(value, 4096)) throw fail('INVALID_DOCUMENT');
  } else if (Array.isArray(value)) {
    if (value.length > 256) throw fail('INVALID_DOCUMENT');
    for (const child of value) safeTree(child, depth + 1);
  } else if (value !== null && typeof value === 'object') {
    if (!plain(value)) throw fail('INVALID_DOCUMENT');
    for (const [key, child] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key) || !text(key)) throw fail('INVALID_DOCUMENT');
      safeTree(child, depth + 1);
    }
  }
}

function modelValid(model) {
  keys(model, ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'], ['id']);
  compatValid(model.compat);
  if (!text(model.id) || (Object.hasOwn(model, 'name') && !text(model.name))) throw fail('INVALID_DOCUMENT');
  for (const key of ['contextWindow', 'maxTokens']) {
    if (Object.hasOwn(model, key) && (!Number.isSafeInteger(model[key]) || model[key] <= 0)) throw fail('INVALID_DOCUMENT');
  }
  if (Object.hasOwn(model, 'input') && (!Array.isArray(model.input) || model.input.length > 2 || model.input.some(value => !['text', 'image'].includes(value)) || new Set(model.input).size !== model.input.length)) throw fail('INVALID_DOCUMENT');
  if (Object.hasOwn(model, 'reasoningEfforts') && model.reasoningEfforts !== false) {
    if (!plain(model.reasoningEfforts) || Object.keys(model.reasoningEfforts).length === 0) throw fail('INVALID_DOCUMENT');
    for (const [effort, wire] of Object.entries(model.reasoningEfforts)) {
      if (!EFFORTS.has(effort) || !(effort === 'off' && wire === null) && !(text(wire, 64) && /^[A-Za-z0-9_-]+$/.test(wire))) throw fail('INVALID_DOCUMENT');
    }
  }
}

function compatValid(compat) {
  if (compat === undefined) return;
  keys(compat, COMPAT_KEYS);
  if (Object.keys(compat).length === 0) throw fail('INVALID_DOCUMENT');
  if (Object.hasOwn(compat, 'supportsDeveloperRole') && typeof compat.supportsDeveloperRole !== 'boolean') throw fail('INVALID_DOCUMENT');
  if (Object.hasOwn(compat, 'maxTokensField') && !MAX_TOKENS_FIELDS.has(compat.maxTokensField)) throw fail('INVALID_DOCUMENT');
}

export function validate(document) {
  safeTree(document);
  if (!Array.isArray(document) || document.length !== 1) throw fail('INVALID_DOCUMENT');
  const [row] = document;
  keys(row, ['id', 'name', 'config'], ['id', 'name', 'config']);
  if (row.id !== 'llm-pi-ai' || row.name !== '@deepseek-ai/dsh-llm-pi-ai') throw fail('INVALID_DOCUMENT');
  keys(row.config, ['providers'], ['providers']);
  const providers = row.config.providers;
  if (!plain(providers)) throw fail('INVALID_DOCUMENT');
  const names = Object.keys(providers);
  if (!names.length || names.length > CREDENTIALS.size || names.some(name => !CREDENTIALS.has(name))) throw fail('INVALID_DOCUMENT');
  const credentialEnv = new Set();
  const routeHashes = [];
  for (const name of names) {
    const provider = providers[name];
    keys(provider, ['displayName', 'apiKeyEnv', 'api', 'baseURL', 'models', 'compat'], ['apiKeyEnv', 'api', 'baseURL', 'models']);
    if (Object.hasOwn(provider, 'displayName') && !text(provider.displayName)) throw fail('INVALID_DOCUMENT');
    // Exact per-provider keys also exclude case aliases of launcher controls on Windows.
    if (provider.apiKeyEnv !== CREDENTIALS.get(name) || !APIS.has(provider.api)) throw fail('INVALID_DOCUMENT');
    if (!text(provider.baseURL, 2048) || /[?#\\\s]/u.test(provider.baseURL) || !/^https?:\/\//u.test(provider.baseURL)) throw fail('INVALID_DOCUMENT');
    let url;
    try { url = new URL(provider.baseURL); } catch { throw fail('INVALID_DOCUMENT'); }
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw fail('INVALID_DOCUMENT');
    compatValid(provider.compat);
    if (!Array.isArray(provider.models) || provider.models.length === 0 || provider.models.length > 100) throw fail('INVALID_DOCUMENT');
    const ids = new Set();
    for (const model of provider.models) {
      modelValid(model);
      if (ids.has(model.id)) throw fail('INVALID_DOCUMENT');
      ids.add(model.id);
    }
    credentialEnv.add(provider.apiKeyEnv);
    // Pin existing destinations without freezing the model catalog or the patch file.
    routeHashes.push(createHash('sha256').update(JSON.stringify([name, provider.api, provider.baseURL, provider.apiKeyEnv])).digest('hex'));
  }
  return { apiKeyEnv: [...credentialEnv].sort(), routeHashes: routeHashes.sort() };
}

/** Verify an operator-owned JSON launch overlay, without importing plugins or
 * resolving credentials. Returns only the verified handle, never configuration.
 * Recheck immediately before launch: the CLI reopens this path, so this is not
 * protection against a hostile same-user writer replacing it after verification.
 * Unknown fields (including unlisted compat fields and headers) fail closed.
 */
export async function verifyProviderPatch(options) {
  if (!plain(options) || Object.keys(options).some(key => !['path', 'sha256'].includes(key))) throw fail('INVALID_CONFIG');
  const { path, sha256 } = options;
  if (typeof path !== 'string' || path.length > 32768 || path.includes('\0') || !isAbsolute(path) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw fail('INVALID_CONFIG');
  const bytes = await readPatch(path);
  if (digest(bytes) !== sha256) throw fail('HASH_MISMATCH');
  let document;
  try { document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw fail('INVALID_DOCUMENT'); }
  return { path, sha256, ...validate(document) };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function readPatch(path) {
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_BYTES) throw Error();
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_BYTES || opened.dev !== before.dev || opened.ino !== before.ino) throw Error();
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
        if (bytesRead === 0) break;
        used += bytesRead;
      }
      if (used > MAX_BYTES) throw Error();
      const after = await lstat(path);
      if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino) throw Error();
      return buffer.subarray(0, used);
    } finally { await handle.close(); }
  } catch { throw fail('UNREADABLE'); }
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
  } catch { throw fail('INVALID_DOCUMENT'); }
}
