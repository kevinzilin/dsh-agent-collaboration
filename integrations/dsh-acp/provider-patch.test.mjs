import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validate, verifyProviderPatch } from './provider-patch.mjs';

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
const checkFailure = (code, field = '') => error => {
  assert.equal(error.code, `DSH_ACP_PROVIDER_PATCH_${code}`);
  assert.doesNotMatch(error.message, /DO_NOT_REVEAL|example\.invalid/);
  assert.ok(error.message.includes(field), error.message);
  assert.equal(error.cause, undefined);
  return true;
};

test('valid declaration returns only path, digests and credential names; model additions preserve the route', async t => {
  const document = sample();
  const initial = await fixture(t, document);
  const { routeHashes } = await verifyProviderPatch({ path: initial.path, sha256: initial.sha256 });
  assert.equal(routeHashes.length, 1); assert.match(routeHashes[0], /^[a-f0-9]{64}$/);
  configOf(document).models.push({ id: 'second', reasoningEfforts: false, maxTokens: 4096 });
  const x = await fixture(t, document);
  assert.deepEqual(await verifyProviderPatch({ path: x.path, sha256: x.sha256 }), { path: x.path, sha256: x.sha256, apiKeyEnv: ['SUB_API_KEY'], routeHashes });
  configOf(document).baseURL = 'https://different.invalid/v1';
  const y = await fixture(t, document);
  assert.notDeepEqual((await verifyProviderPatch({ path: y.path, sha256: y.sha256 })).routeHashes, routeHashes);
});

test('custom providers support new protocols, efforts and flat compatibility fields', async t => {
  const document = sample();
  document[0].config.providers['Acme_v2-local'] = {
    apiKeyEnv: 'CUSTOM_API_KEY', api: 'acme-responses', baseURL: 'http://127.0.0.1:18080/v1',
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_output_tokens', version: 2 },
    models: [{ id: 'fixture', compat: { futureFlag: true }, reasoningEfforts: { off: 'off', ultra: 'high', persistent: 'long_run' } }],
  };
  const { path, sha256 } = await fixture(t, document);
  const result = await verifyProviderPatch({ path, sha256 });
  assert.deepEqual(result.apiKeyEnv, ['CUSTOM_API_KEY', 'SUB_API_KEY']);
  assert.equal(new Set(result.routeHashes).size, 2);
});

const rejectsField = (document, field) => assert.throws(() => validate(document), checkFailure('INVALID_DOCUMENT', field));
test('provider names and counts are bounded; diagnostics hide dynamic keys and values', () => {
  const document = sample(), provider = configOf(document);
  for (const name of ['', '-DO_NOT_REVEAL', 'a'.repeat(65), '__proto__', 'prototype', 'constructor']) {
    document[0].config.providers = { [name]: provider };
    rejectsField(document, 'providers[0]');
  }
  document[0].config.providers = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['p' + i, provider]));
  assert.equal(validate(document).routeHashes.length, 64);
  document[0].config.providers.extra = provider;
  rejectsField(document, 'providers');
  document[0].config.providers = { DO_NOT_REVEAL: provider };
  provider.models[0].id = '!!js DO_NOT_REVEAL';
  rejectsField(document, 'providers[0].models[0].id');
});

test('compat and effort maps reject credential and prototype keys, nested or unsafe values', () => {
  const document = sample(), provider = configOf(document), model = provider.models[0];
  const forbidden = ['__proto__', 'constructor', 'prototype', 'headers', 'apiKey', 'apiKeyEnv', 'baseURL'];
  for (const key of forbidden) {
    model.reasoningEfforts = { [key]: 'DO_NOT_REVEAL' };
    rejectsField(document, 'reasoningEfforts');
  }
  model.reasoningEfforts = false;
  const bad = [null, [], ...forbidden.map(key => ({ [key]: 'DO_NOT_REVEAL' })),
    ...[null, {}, [], '!!js DO_NOT_REVEAL', '${DO_NOT_REVEAL}'].map(value => ({ extra: value }))];
  for (const target of [provider, model]) {
    for (const compat of bad) {
      target.compat = compat;
      rejectsField(document, '.compat');
    }
    delete target.compat;
  }
});

test('credentials cannot reference system, proxy or launcher variables', () => {
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'PATH', 'Path', 'DSH_HOME', 'dsh_permission_mode', 'ELECTRON_RUN_AS_NODE', 'HOME',
    'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'LD_PRELOAD', 'DYLD_LIBRARY_PATH', 'PYTHONPATH', 'NPM_CONFIG_PREFIX', 'A', 'A'.repeat(129)]) {
    const document = sample(); configOf(document).apiKeyEnv = name;
    rejectsField(document, 'providers[0].apiKeyEnv');
  }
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

test('only the pi-ai override and declared provider fields are accepted', async t => {
  const changes = [
    x => x.push(x[0]), x => { x[0].insert = []; }, x => { x[0].id = 'acp'; },
    x => { x[0].name = 'DO_NOT_REVEAL'; }, x => { delete x[0].name; },
    x => { x[0].disabled = false; }, x => { x[0].config.extra = true; },
    x => { x[0].config.providers = null; }, x => { delete x[0].config.providers.sub; },
    x => { configOf(x).headers = { Authorization: 'DO_NOT_REVEAL' }; },
    x => { configOf(x).apiKey = 'DO_NOT_REVEAL'; }, x => { configOf(x).DO_NOT_REVEAL = true; },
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
    x => { configOf(x).models[0].compat = { headers: {key: 'DO_NOT_REVEAL'} }; },
    x => { configOf(x).models[0].reasoningEfforts = { high: null }; },
    x => { configOf(x).models[0].reasoningEfforts = { 'bad key': 'high' }; },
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
