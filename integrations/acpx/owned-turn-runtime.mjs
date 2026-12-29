import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Compatibility shim, NOT an upstream runtime API. No installed file is changed.
// Only the inspected 0.23.0 engine is transformed, and all external modules retain
// their original URLs (and therefore their Error/SDK class identities).
export const PINNED_ACPX_VERSION = '0.23.0';
export const ENGINE_FILE = 'queue-owner-runtime-gIOqwtV0.js';
export const SOURCE_HASHES = Object.freeze({
  [ENGINE_FILE]: '4c67100029236f7ebcb5ea4fa1a3e5919afca4536b3ef3628ceddb25531e7983',
  'ipc-CyhxsuDZ.js': '21d3530ccbba084941a74f823a4f2e547997c5f32a60ea5a7a4cd8762ff1a80f',
  'agent-registry-CxpAF3nI.js': 'f44da84e4fd6af0f66b9beb949508d39ed353dab8a89f40e8fb1fef8f4a8ea72',
});
const DEPENDENCY_HASHES = Object.freeze({
  '@openclaw/fs-safe/advanced': '9e234a023577273d5332987c024c5cb2891d20c24c1735575cb46338d7c2ce27',
  '@openclaw/fs-safe/durability': '2a9c105a960e36d3e4a429020e9bb7f77ffdf72a284e533d4208546e58655583',
  '@openclaw/fs-safe/file-lock': '64f6ff9644a252dc503ec04249c841247431b4778677691e81b65eef1fcf0e3e',
  '@agentclientprotocol/sdk': 'd2970930c65e3abe6756be3da773f10283f2db84968c42bc08589d36e9f843ae',
  '@openclaw/fs-safe/errors': 'ff1e16835a845f9d2a7278abbad6c7ac4a48c6481a6bce66f2ca40172c6457d1',
  '@openclaw/fs-safe/path': '9e1af8facd5a44b38a3440585ccd5422e0e416b11df7f8ec89c1a479f4b2564f',
  '@openclaw/fs-safe/root': 'c13b886e66b7684d1025acb4993da8a11f07a82dd811241f14a47f84c2ed72dd',
});
const BUILTINS = new Set(['node:fs', 'node:url', 'node:path', 'node:child_process', 'node:fs/promises', 'node:timers/promises', 'node:crypto', 'node:stream', 'node:readline/promises']);
const digest = value => createHash('sha256').update(value).digest('hex');
function incompatible(label) {
  return Object.assign(new Error(`Pinned ACPX owned-turn adapter is incompatible (${label}); no fallback was attempted`), { code: 'ACPX_OWNED_RUNTIME_INCOMPATIBLE' });
}
function replaceOnce(source, oldText, newText, label) {
  const at = source.indexOf(oldText);
  if (at < 0 || source.indexOf(oldText, at + oldText.length) >= 0) throw incompatible(label);
  return source.slice(0, at) + newText + source.slice(at + oldText.length);
}
const ADMISSION = `function assertRequiredLoadedSession(options, record) {
	if (typeof options.requiredLoadedSessionId !== "string" || !options.requiredLoadedSessionId.trim() ||
		options.strictResume !== true || !options.client || record.closed ||
		record.acpSessionId !== options.requiredLoadedSessionId ||
		record.agentSessionId !== options.requiredAgentSessionId ||
		(options.sessionRecordId !== undefined && record.acpxRecordId !== options.sessionRecordId) ||
		!options.client.hasReusableSession(options.requiredLoadedSessionId)) {
		throw Object.assign(new Error("The exact initially loaded native session is no longer available; reconnect and replacement are forbidden"), { code: "SESSION_MISMATCH" });
	}
	options.ownedSignal?.throwIfAborted();
	options.waitSignal?.throwIfAborted();
}
`;

// Pure deterministic transform; a hash mismatch is rejected even when called
// directly by a test. The resolver never receives arbitrary source specifiers.
export function transformOwnedTurnSource(source, engineURL, imports) {
  if (digest(source) !== SOURCE_HASHES[ENGINE_FILE]) throw incompatible('engine hash');
  let out = replaceOnce(source, 'const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));',
    `const MODULE_DIR = path.dirname(fileURLToPath(${JSON.stringify(String(engineURL))}));`, 'module location');
  out = replaceOnce(out, 'async function createSessionRecordWithClient(client, options, resumedRecordId) {',
    'async function createSessionRecordWithClient(client, options, resumedRecordId) {\n\tif (typeof resumedRecordId !== "string" || !resumedRecordId.trim() || options.resumeSessionId !== undefined || options.sessionOptions?.model !== undefined || (options.configOptions !== undefined && (!Array.isArray(options.configOptions) || options.configOptions.length !== 0))) throw Object.assign(new Error("Owned bootstrap requires a preallocated record and configuration after the identity observer"), { code: "INVALID_INPUT" });', 'creation preconditions');
  out = replaceOnce(out, 'async function runOwnedSessionPrompt(options) {', ADMISSION + 'async function runOwnedSessionPrompt(options) {', 'admission declaration');
  out = replaceOnce(out, '\toptions.ownedSignal?.throwIfAborted();\n\tconst { conversation, promptMessageId } = preparePromptConversation(record, options);',
    '\tassertRequiredLoadedSession(options, record);\n\toptions.ownedSignal?.throwIfAborted();\n\tconst { conversation, promptMessageId } = preparePromptConversation(record, options);', 'pre-journal admission');
  out = replaceOnce(out, '\t\t\t\treturn await connectAndLoadSession({\n\t\t\t\t\tclient,\n\t\t\t\t\trecord,',
    '\t\t\t\tassertRequiredLoadedSession(options, record);\n\t\t\t\treturn await connectAndLoadSession({\n\t\t\t\t\tstrictResume: true,\n\t\t\t\t\trequiredLoadedSessionId: options.requiredLoadedSessionId,\n\t\t\t\t\trequiredAgentSessionId: options.requiredAgentSessionId,\n\t\t\t\t\tclient,\n\t\t\t\t\trecord,', 'pre-connect admission');
  // Publish pending configuration only after startup, before the first
  // native create/resume RPC. Both hooks run under the caller's turn guard.
  for(const anchor of ['const createdState = options.resumeSessionId ?', 'const loadState = await loadOrCreateRuntimeSession({'])
    out=replaceOnce(out,anchor,'await options.beforeSession?.();\n\t'+anchor,'pre-session admission');
  // ACPX otherwise drops the last child reference even when the final wait
  // timed out. Propagate that result through its existing close failure path.
  const lastWait='await this.signalAgentAndDescendants(child, "SIGKILL", AGENT_CLOSE_KILL_GRACE_MS, deadline)';
  out=replaceOnce(out,lastWait+';', 'if (!('+lastWait+')) throw Object.assign(new Error("Native process retirement unconfirmed"), {code:"CLEANUP_FAILED"});','native termination');
  // The pinned client drops snapshot status and combines both exit witnesses.
  // Observe the existing operations only. No additional probes or waits.
  const capture='if (descendants) await descendants.capture(Math.max(1, deadline - performance.now()));';
  out=replaceOnce(out,capture,
    'if (descendants) { const snapshot = await descendants.capture(Math.max(1, deadline - performance.now())); this.options.observeRetirement?.("snapshot", {pid:child.pid, snapshot}); }','snapshot evidence');
  const exit='return exited && descendantsExited;';
  out=replaceOnce(out,exit,
    'this.options.observeRetirement?.("wait", {pid:child.pid, signal, exited, descendantsExited, exitCode:child.exitCode}); '+exit,'exit evidence');
  // Pass the original exception before journal finalization can supersede it.
  out=out.replaceAll('options.onClientCloseFailure?.();','options.onClientCloseFailure?.(error);');
  // Reject a replacement before replaying saved model or effort controls.
  const loaded = 'const { resumed, loadError, sessionId, createdFreshSession, pendingAgentSessionId, sessionModels } = loadState;';
  out = replaceOnce(out, loaded, loaded +
    '\n\tif (sessionId !== originalSessionId || pendingAgentSessionId !== originalAgentSessionId) throw Object.assign(new Error("Native identity changed on resume"), { code: "SESSION_MISMATCH" });', 'resume identity');
  // ACPX fills missing setter replies with the requested value in its record.
  // Expose the last native snapshot separately, including an absent reply.
  out = replaceOnce(out, 'configOptionsPresent: loadResult.configOptionsPresent,',
    'configOptions: loadResult.configOptions,\n\t\t\tconfigOptionsPresent: loadResult.configOptionsPresent,', 'loaded options');
  out = replaceOnce(out, 'replayed: true,\n\t\t\t\tmodels: advertisedModelState(params.record.acpx)',
    'replayed: true,\n\t\t\t\tconfigOptions: response?.configOptions,\n\t\t\t\tmodels: advertisedModelState(params.record.acpx)', 'replayed options');
  out = replaceOnce(out, 'options.onSessionIdResolved?.(sessionId);\n\treturn {',
    'options.onSessionIdResolved?.(sessionId);\n\treturn {\n\t\tnativeConfigOptions: preferenceReplay.configReplay.replayed ? preferenceReplay.configReplay.configOptions : preferenceReplay.modelReplay.replayed ? preferenceReplay.modelReplay.configOptions : loadState.configOptions,', 'native option evidence');
  out = replaceOnce(out, '\tconst reusingLoadedSession = client.hasReusableSession(record.acpSessionId);',
    '\tif (options.requiredLoadedSessionId !== undefined) assertRequiredLoadedSession(options, record);\n\tconst reusingLoadedSession = client.hasReusableSession(record.acpSessionId);\n\tif (options.requiredLoadedSessionId !== undefined && !reusingLoadedSession) throw Object.assign(new Error("Initial native connection became unavailable"), { code: "SESSION_MISMATCH" });', 'no reconnect admission');
  // Caller already holds the guard for this preallocated recordId. This observer
  // lets it durably retain the native identity before any configuration mutation.
  out = replaceOnce(out, '\tpersistSessionOptions(record, options.sessionOptions);\n\tapplyConfigOptionsToRecord(record, createdState.sessionResult);',
    '\tawait options.onCreatedRecord?.(record);\n\tassertControlAuthority({ signal: options.signal });\n\tpersistSessionOptions(record, options.sessionOptions);\n\tapplyConfigOptionsToRecord(record, createdState.sessionResult);', 'created identity observer');
  const seen = new Set();
  out = out.replace(/^(import [^\n]+ from )"([^"\n]+)";/gm, (whole, prefix, specifier) => {
    if (seen.has(specifier)) throw incompatible('duplicate import');
    seen.add(specifier);
    if (BUILTINS.has(specifier)) return whole;
    const target = imports[specifier];
    if (typeof target !== 'string' || !target.startsWith('file:')) throw incompatible('dependency import');
    return `${prefix}${JSON.stringify(target)};`;
  });
  if (seen.size !== 18 || Object.keys(imports).some(key => !seen.has(key))) throw incompatible('import surface');
  const exportLine = out.match(/^export \{[^\n]+\};$/gm);
  if (exportLine?.length !== 1) throw incompatible('export surface');
  out = replaceOnce(out, exportLine[0], 'export { AcpClient as J, advertisedModelState as q, applyModelSelection as j, applyConfigOptionSelection as O, resolveRequestedModelId as et, resolveRequestedConfigOption as $, applyLifecycleSnapshotToRecord as R, DISCARD_OUTPUT_FORMATTER as s, withTimeout as mt, connectAndLoadSession, sessionOptionsFromRecord, createSessionRecordWithClient, runOwnedSessionPrompt };', 'narrow exports');
  return out;
}

/** Lazy loader. runtimeURL must be the caller's trusted local acpx dist/runtime.js.
 * The test-only second argument changes I/O for offline rejection fixtures; callers
 * must never serialize/forward it from user input. Imports run only after all pins.
 * This guards accidental version drift, not a hostile filesystem racing imports.
 */
export async function loadOwnedTurnRuntime(runtimeURL, dependencies = {}) {
  let runtime;
  try { runtime = new URL(runtimeURL); } catch { throw incompatible('runtime URL'); }
  if (runtime.protocol !== 'file:' || runtime.search || runtime.hash || !runtime.pathname.endsWith('/dist/runtime.js')) throw incompatible('runtime URL');
  const read = dependencies.readFile ?? readFile;
  const load = dependencies.importModule ?? (url => import(url));
  const engineURL = new URL(ENGINE_FILE, runtime);
  const require = createRequire(runtime);
  let source;
  const imports = Object.create(null);
  try {
    const pkg = JSON.parse(await read(new URL('../package.json', runtime), 'utf8'));
    if (pkg.name !== 'acpx' || pkg.version !== PINNED_ACPX_VERSION) throw incompatible('package version');
    for (const [file, hash] of Object.entries(SOURCE_HASHES)) {
      const url = new URL(file, runtime);
      const contents = await read(url);
      if (file !== ENGINE_FILE && digest(contents) !== hash) throw incompatible('source hash');
      if (file === ENGINE_FILE) source = contents.toString('utf8');
      else imports[`./${file}`] = url.href;
    }
    for (const [specifier, hash] of Object.entries(DEPENDENCY_HASHES)) {
      const url = pathToFileURL(require.resolve(specifier));
      if (digest(await read(url)) !== hash) throw incompatible('dependency hash');
      imports[specifier] = url.href;
    }
  } catch (error) {
    if (error?.code === 'ACPX_OWNED_RUNTIME_INCOMPATIBLE') throw error;
    throw incompatible('source unavailable');
  }
  const transformed = transformOwnedTurnSource(source, engineURL.href, imports);
  // The URL is deterministic: repeated loads reuse the SAME module namespace.
  return load('data:text/javascript;base64,' + Buffer.from(transformed).toString('base64'));
}
