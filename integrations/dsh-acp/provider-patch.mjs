import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const MAX_BYTES = 256 * 1024;
const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);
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
  keys(model, ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts'], ['id']);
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

function validate(document) {
  safeTree(document);
  if (!Array.isArray(document) || document.length !== 1) throw fail('INVALID_DOCUMENT');
  const [row] = document;
  keys(row, ['id', 'name', 'config'], ['id', 'name', 'config']);
  if (row.id !== 'llm-pi-ai' || row.name !== '@deepseek-ai/dsh-llm-pi-ai') throw fail('INVALID_DOCUMENT');
  keys(row.config, ['providers'], ['providers']);
  keys(row.config.providers, ['sub'], ['sub']);
  const provider = row.config.providers.sub;
  keys(provider, ['displayName', 'apiKeyEnv', 'api', 'baseURL', 'models'], ['apiKeyEnv', 'api', 'baseURL', 'models']);
  if (Object.hasOwn(provider, 'displayName') && !text(provider.displayName)) throw fail('INVALID_DOCUMENT');
  // A credential-reference name is copied, never its resolved value. Syntax is
  // not a secret detector: the operator must review the declaration's provenance.
  if (!text(provider.apiKeyEnv, 128) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv) || !APIS.has(provider.api)) throw fail('INVALID_DOCUMENT');
  if (!text(provider.baseURL, 2048) || /[?#\\\s]/u.test(provider.baseURL) || !/^https?:\/\//u.test(provider.baseURL)) throw fail('INVALID_DOCUMENT');
  let url;
  try { url = new URL(provider.baseURL); } catch { throw fail('INVALID_DOCUMENT'); }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw fail('INVALID_DOCUMENT');
  if (!Array.isArray(provider.models) || provider.models.length === 0 || provider.models.length > 100) throw fail('INVALID_DOCUMENT');
  const ids = new Set();
  for (const model of provider.models) {
    modelValid(model);
    if (ids.has(model.id)) throw fail('INVALID_DOCUMENT');
    ids.add(model.id);
  }
}

/** Verify an operator-owned JSON launch overlay, without importing plugins or
 * resolving credentials. Returns only the verified handle, never configuration.
 * Recheck immediately before launch: the CLI reopens this path, so this is not
 * protection against a hostile same-user writer replacing it after verification.
 * Unknown fields (including compat/headers) fail closed; extend deliberately.
 */
export async function verifyProviderPatch(options) {
  if (!plain(options) || Object.keys(options).some(key => !['path', 'sha256'].includes(key))) throw fail('INVALID_CONFIG');
  const { path, sha256 } = options;
  if (typeof path !== 'string' || path.length > 32768 || path.includes('\0') || !isAbsolute(path) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw fail('INVALID_CONFIG');
  let bytes;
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
      bytes = buffer.subarray(0, used);
    } finally { await handle.close(); }
  } catch { throw fail('UNREADABLE'); }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw fail('HASH_MISMATCH');
  let document;
  try { document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw fail('INVALID_DOCUMENT'); }
  validate(document);
  return { path, sha256 };
}
