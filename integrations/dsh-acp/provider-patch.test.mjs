import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyProviderPatch } from './provider-patch.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sample = () => [{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { sub: {
  displayName: 'Sub fixture', apiKeyEnv: 'SUB_API_KEY', api: 'openai-responses', baseURL: 'https://example.invalid/v1',
  models: [{ id: 'gpt-6.2-sol', name: 'Test model', contextWindow: 100000, input: ['text'], reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }],
} } } }];
async function fixture(t, value = sample()) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provider-patch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'overlay.json');
  const bytes = typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value);
  await writeFile(path, bytes);
  return { root, path, sha256: digest(bytes) };
}
const configOf = x => x[0].config.providers.sub;
const checkFailure = code => error => {
  assert.equal(error.code, `DSH_ACP_PROVIDER_PATCH_${code}`);
  assert.doesNotMatch(error.message, /DO_NOT_REVEAL/);
  assert.equal(error.cause, undefined);
  return true;
};

test('valid declaration returns only path and digest; preserves model/effort catalog', async t => {
  const document = sample();
  configOf(document).models.push({ id: 'second', reasoningEfforts: false, maxTokens: 4096 });
  const x = await fixture(t, document);
  assert.deepEqual(await verifyProviderPatch({ path: x.path, sha256: x.sha256 }), { path: x.path, sha256: x.sha256 });
});

test('invalid config cannot supply relative paths, NUL, hashes, or extra arguments', async () => {
  for (const options of [undefined, null, [], {}, { path: 'relative', sha256: 'a'.repeat(64) }, { path: join(tmpdir(), 'x\0'), sha256: 'a'.repeat(64) }, { path: tmpdir(), sha256: 'A'.repeat(64) }, { path: tmpdir(), sha256: 'a'.repeat(64), config: {} }]) {
    await assert.rejects(verifyProviderPatch(options), checkFailure('INVALID_CONFIG'));
  }
});

test('hash binds exact bytes before JSON parsing', async t => {
  const x = await fixture(t, 'DO_NOT_REVEAL invalid JSON');
  await assert.rejects(verifyProviderPatch({ path: x.path, sha256: '0'.repeat(64) }), checkFailure('HASH_MISMATCH'));
  await assert.rejects(verifyProviderPatch({ path: x.path, sha256: x.sha256 }), checkFailure('INVALID_DOCUMENT'));
});

test('missing files, directories, oversized documents are refused', async t => {
  const x = await fixture(t, ' '.repeat(256 * 1024 + 1));
  for (const path of [x.path, x.root, join(x.root, 'missing')]) {
    await assert.rejects(verifyProviderPatch({ path, sha256: x.sha256 }), checkFailure('UNREADABLE'));
  }
});

test('symlink documents are refused when host permits creating them', async t => {
  const x = await fixture(t);
  const link = join(x.root, 'link.json');
  try { await symlink(x.path, link, 'file'); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip('Host does not permit creating file symlinks');
    throw error;
  }
  await assert.rejects(verifyProviderPatch({ path: link, sha256: x.sha256 }), checkFailure('UNREADABLE'));
});

test('malformed UTF-8 and untrusted syntax never leak source text', async t => {
  for (const content of ['[{"DO_NOT_REVEAL":', '!!js DO_NOT_REVEAL', Buffer.from([0xff, 0xfe, 0x00])]) {
    const x = await fixture(t, content);
    await assert.rejects(verifyProviderPatch({ path: x.path, sha256: x.sha256 }), checkFailure('INVALID_DOCUMENT'));
  }
});

test('only the exact pi-ai override and sub route are accepted', async t => {
  const changes = [
    x => x.push(x[0]), x => { x[0].insert = []; }, x => { x[0].id = 'acp'; },
    x => { x[0].name = 'DO_NOT_REVEAL'; }, x => { delete x[0].name; },
    x => { x[0].disabled = false; }, x => { x[0].config.extra = true; },
    x => { x[0].config.providers.other = configOf(x); }, x => { delete x[0].config.providers.sub; },
    x => { configOf(x).headers = { Authorization: 'DO_NOT_REVEAL' }; },
    x => { configOf(x).apiKey = 'DO_NOT_REVEAL'; }, x => { configOf(x).compat = {}; },
    x => { configOf(x).api = 'DO_NOT_REVEAL'; }, x => { configOf(x).apiKeyEnv = 'sk-DO_NOT_REVEAL'; },
    x => { delete configOf(x).apiKeyEnv; }, x => { configOf(x).displayName = '!!js DO_NOT_REVEAL'; },
    x => { configOf(x).models[0].name = '\u0000DO_NOT_REVEAL'; },
  ];
  for (const change of changes) {
    const document = sample(); change(document);
    const x = await fixture(t, document);
    await assert.rejects(verifyProviderPatch({ path: x.path, sha256: x.sha256 }), checkFailure('INVALID_DOCUMENT'));
  }
});

test('endpoint credentials, query, fragment, non-http schemes and URL normalization tricks are refused', async t => {
  for (const baseURL of ['https://user:DO_NOT_REVEAL@example.invalid/v1', 'https://example.invalid/v1?key=DO_NOT_REVEAL', 'https://example.invalid/v1#DO_NOT_REVEAL', 'https://example.invalid/v1?', 'file:///DO_NOT_REVEAL', 'https:\\example.invalid', ' https://example.invalid', 'https://example.invalid/ DO_NOT_REVEAL']) {
    const document = sample(); configOf(document).baseURL = baseURL;
    const x = await fixture(t, document);
    await assert.rejects(verifyProviderPatch({ path: x.path, sha256: x.sha256 }), checkFailure('INVALID_DOCUMENT'));
  }
});

test('model fields, effort maps, duplicate model ids and dangerous keys fail closed', async t => {
  const changes = [
    x => { configOf(x).models = []; }, x => { configOf(x).models.push(configOf(x).models[0]); },
    x => { configOf(x).models[0].contextWindow = 0; }, x => { configOf(x).models[0].maxTokens = 1.5; },
    x => { configOf(x).models[0].input = ['audio']; }, x => { configOf(x).models[0].input = ['text', 'text']; },
    x => { configOf(x).models[0].apiKey = 'DO_NOT_REVEAL'; }, x => { configOf(x).models[0].reasoningEfforts = {}; },
    x => { configOf(x).models[0].reasoningEfforts = { high: null }; },
    x => { configOf(x).models[0].reasoningEfforts = { ultra: 'high' }; },
    x => { configOf(x).models[0].reasoningEfforts = { high: '!!js DO_NOT_REVEAL' }; },
  ];
  for (const change of changes) {
    const document = sample(); change(document);
    const x = await fixture(t, document);
    await assert.rejects(verifyProviderPatch({ path: x.path, sha256: x.sha256 }), checkFailure('INVALID_DOCUMENT'));
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const document = sample(); Object.defineProperty(configOf(document), key, { value: { secret: 'DO_NOT_REVEAL' }, enumerable: true });
    const x = await fixture(t, document);
    await assert.rejects(verifyProviderPatch({ path: x.path, sha256: x.sha256 }), checkFailure('INVALID_DOCUMENT'));
  }
});
