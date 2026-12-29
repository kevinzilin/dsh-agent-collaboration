import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadOwnedTurnRuntime, transformOwnedTurnSource, ENGINE_FILE, SOURCE_HASHES } from './owned-turn-runtime.mjs';

import { resolveAcpxPaths } from './runtime-paths.mjs';

// Local pinned source only; neither subprocesses nor a model are started.
const runtimeURL = resolveAcpxPaths().runtimeUrl;
async function transformed() {
  let source;
  await loadOwnedTurnRuntime(runtimeURL, { importModule: async url => {
    assert.ok(url.startsWith('data:text/javascript;base64,'));
    source = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
    return {};
  } });
  return source;
}
const errorCode = { code: 'ACPX_OWNED_RUNTIME_INCOMPATIBLE' };

test('verified native namespace imports without starting any agent; repeated loads preserve identity', async () => {
  const one = await loadOwnedTurnRuntime(runtimeURL);
  const two = await loadOwnedTurnRuntime(runtimeURL);
  assert.equal(one, two);
  assert.equal(one.J, two.J);
  assert.deepEqual(Object.keys(one).sort(), ['$', 'J', 'O', 'R', 'connectAndLoadSession', 'sessionOptionsFromRecord', 'createSessionRecordWithClient', 'et', 'j', 'mt', 'q', 'runOwnedSessionPrompt', 's'].sort());
});

test('creation requires a preallocated identity and rejects configuration before observer', async () => {
  const runtime = await loadOwnedTurnRuntime(runtimeURL);
  let calls = 0;
  const client = { start() { calls++; }, createSession() { calls++; }, setSessionModel() { calls++; } };
  for (const [options, recordId] of [[{}, undefined], [{}, ' '], [{ resumeSessionId: 'native' }, 'record'], [{ sessionOptions: { model: 'm' } }, 'record'], [{ configOptions: [{ configId: 'effort', value: 'high' }] }, 'record'], [{ configOptions: {} }, 'record']]) {
    await assert.rejects(runtime.createSessionRecordWithClient(client, options, recordId), { code: 'INVALID_INPUT' });
  }
  assert.equal(calls, 0);
});

test('absolute dependency URLs preserve original IPC error identity and module directory', async () => {
  let observed;
  await loadOwnedTurnRuntime(runtimeURL, { importModule: async url => {
    const source = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
    observed = await import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { SessionResumeRequiredError as fixtureError, MODULE_DIR as fixtureDir };').toString('base64'));
    return {};
  } });
  const original = await import(new URL('ipc-CyhxsuDZ.js', runtimeURL).href);
  assert.equal(observed.fixtureError, original.Qt);
  assert.ok(new observed.fixtureError('offline') instanceof original.Qt);
  const { fileURLToPath } = await import('node:url');
  const { dirname } = await import('node:path');
  assert.equal(observed.fixtureDir, dirname(fileURLToPath(new URL(ENGINE_FILE, runtimeURL))));
});

test('only pinned source transforms and existing native journal remains unchanged', async () => {
  const original = await readFile(new URL(ENGINE_FILE, runtimeURL), 'utf8');
  assert.equal(createHash('sha256').update(original).digest('hex'), SOURCE_HASHES[ENGINE_FILE]);
  assert.throws(() => transformOwnedTurnSource(original + '\n', new URL(ENGINE_FILE, runtimeURL).href, {}), errorCode);
  const source = await transformed();
  const section = (value, from, to) => value.slice(value.indexOf(from), value.indexOf(to, value.indexOf(from)));
  assert.equal(section(source, 'async function runFinalizedSessionPrompt(', 'function assertRequiredLoadedSession('),
    section(original, 'async function runFinalizedSessionPrompt(', 'async function runOwnedSessionPrompt('));
  assert.match(source, /strictResume: true,\n\s+requiredLoadedSessionId: options.requiredLoadedSessionId/);
  assert.match(source, /await options\.onCreatedRecord\?\.\(record\);/);
  assert.doesNotMatch(source, /import\.meta\.url/);
  assert.doesNotMatch(source, /from "\./);
  assert.doesNotMatch(source, /from "@/);
});

test('wrong version, missing source and changed dependency reject before import', async () => {
  for (const corrupt of ['version', 'engine', 'ipc', 'sdk', 'missing']) {
    let imported = 0;
    await assert.rejects(loadOwnedTurnRuntime(runtimeURL, {
      readFile: async (url, encoding) => {
        if (corrupt === 'version' && url.pathname.endsWith('/acpx/package.json')) return '{"name":"acpx","version":"0.24.0"}';
        if (corrupt === 'missing') throw Object.assign(new Error('private path sentinel'), { code: 'ENOENT' });
        const value = await readFile(url, encoding);
        if ((corrupt === 'engine' && url.pathname.endsWith(ENGINE_FILE)) || (corrupt === 'ipc' && url.pathname.endsWith('ipc-CyhxsuDZ.js')) || (corrupt === 'sdk' && url.pathname.endsWith('/sdk/dist/acp.js'))) return Buffer.from('changed');
        return value;
      },
      importModule: async () => { imported++; },
    }), error => error.code === errorCode.code && !error.message.includes('private path sentinel'));
    assert.equal(imported, 0, corrupt);
  }
  for (const url of [undefined, 'https://example.test/dist/runtime.js', 'file:///tmp/dist/runtime.js?override=1', 'file:///tmp/dist/other.js']) {
    await assert.rejects(loadOwnedTurnRuntime(url, { readFile: () => assert.fail('must not read') }), errorCode);
  }
});

// Execute the EXACT transformed admission prefix, substituting only native disk
// lookup and perf measurement. This is a behavior test of the gate ordering; the
// end-to-end native writer/lock fixture lives with the lifecycle integration tests.
function gateHarness(source, connect = false) {
  const gate = source.slice(source.indexOf('function assertRequiredLoadedSession('), source.indexOf('async function runOwnedSessionPrompt('));
  const start = source.indexOf(connect ? 'async function connectAndLoadSession(options) {' : 'async function runOwnedSessionPrompt(options) {');
  const end = source.indexOf(connect ? '\n\tif (reusingLoadedSession) incrementPerfCounter' : '\n\toptions.ownedSignal?.throwIfAborted();\n\tconst { conversation, promptMessageId }', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end) + '\n return "admitted";\n}';
  return new Function('resolveSessionRecord', 'startPerfTimer', 'measurePerf', 'assertControlAuthority', 'requiresSameSession', 'cloneSessionAcpxState', 'getDesiredModeId', 'getDesiredModelId', 'getDesiredConfigOptions', 'isProcessAlive', 'logReconnectAttempt',
    'const rendersAcpErrors = () => false;\n' + gate + body + `; return ${connect ? 'connectAndLoadSession' : 'runOwnedSessionPrompt'};`);
}

test('exact native identity/dead client fails before prompt persistence or connect dispatch', async () => {
  const source = await transformed();
  let starts = 0, loads = 0, news = 0;
  const client = { hasReusableSession: () => true, start() { starts++; }, loadSession() { loads++; }, createSession() { news++; } };
  const record = { acpxRecordId: 'record', acpSessionId: 'native', closed: false };
  const opts = { sessionRecordId: 'record', client, strictResume: true, requiredLoadedSessionId: 'native' };
  const run = gateHarness(source)(async () => record, () => {}, async (_name, work) => work());
  assert.equal(await run(opts), 'admitted');
  for (const override of [{ strictResume: false }, { requiredLoadedSessionId: undefined }, { requiredLoadedSessionId: 'other' }, { requiredAgentSessionId:'other' }, { sessionRecordId: 'other' }, { client: undefined }, { client: { ...client, hasReusableSession: () => false } }]) {
    await assert.rejects(run({ ...opts, ...override }), { code: 'SESSION_MISMATCH' });
  }
  record.closed = true;
  await assert.rejects(run(opts), { code: 'SESSION_MISMATCH' });
  record.closed = false;
  const signal = AbortSignal.abort(Object.assign(new Error('cancelled'), { code: 'ABORTED' }));
  await assert.rejects(run({ ...opts, waitSignal: signal }), { code: 'ABORTED' });
  assert.deepEqual([starts, loads, news], [0, 0, 0]);
});

test('native close cannot discard a child when termination did not settle',async()=>{
  const {J:Client}=await loadOwnedTurnRuntime(runtimeURL);
  const client=new Client({agentCommand:'offline',cwd:process.cwd()});
  const child=Object.assign(new (await import('node:events')).EventEmitter(),{pid:42,exitCode:null,signalCode:null});
  client.agent=child;
  client.signalAgentAndDescendants=async()=>false;
  client.detachAgentHandles=()=>{};
  await assert.rejects(client.close(),e=>e.cause?.code==='CLEANUP_FAILED');
  assert.equal(client.agent,child);
});

test('pre-connect gate blocks reconnect even if client becomes unavailable during reuse check', async () => {
  const source = await transformed();
  let checks = 0, starts = 0, loads = 0, news = 0;
  const record = { acpxRecordId: 'record', acpSessionId: 'native', closed: false };
  const client = {
    hasReusableSession: () => ++checks === 1,
    start() { starts++; }, loadSession() { loads++; }, createSession() { news++; },
  };
  const run = gateHarness(source, true)(null, null, null, () => {}, () => true, value => value, () => undefined, () => undefined, () => ({}), () => false, () => {});
  await assert.rejects(run({ record, client, strictResume: true, requiredLoadedSessionId: 'native' }), { code: 'SESSION_MISMATCH' });
  assert.equal(checks, 2);
  assert.deepEqual([starts, loads, news], [0, 0, 0]);
});
