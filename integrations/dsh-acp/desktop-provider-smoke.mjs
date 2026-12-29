import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { resolveInstalledPolicy, restrictForCodex } from './installed-policy.mjs';
import { createAcpClient } from './client.mjs';
const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-provider-')));
const cwd = join(home, 'workspace'), dshHome = join(home, '.dsh'), dir = join(dshHome, 'profiles', 'desktop');
// DSH hides catalog entries without a credential. This disposable, non-secret
// marker exists only in the isolated child. Never import the operator's keys.
const env = { STRATA_LOCAL_API_KEY: 'fixture-not-a-credential',
  HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: process.env.LOCALAPPDATA,
  DSH_NODE_EXECUTABLE: process.env.DSH_NODE_EXECUTABLE, DSH_INSTALL_DIR: process.env.DSH_INSTALL_DIR };
const policy = { schemaVersion: 2, approved: true, runtime: { mode: 'installed', providerPatch: 'desktop', dshHome, agentsHome: join(home, 'agents') },
  permissionModes: ['read-only','workspace-write'], defaultPermissionMode: 'read-only' };
await mkdir(cwd); await mkdir(dir, { recursive: true });
let stage = 'resolve', previous;
try {
  for (const port of [48121,48122]) {
    const baseURL = 'http://127.0.0.1:' + port + '/v1';
    const id = 'fixture-' + port;
    const source = `- id: unrelated
  config:
    disabled: !!js "false"
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      strata-local:
        displayName: Fixture
        api: openai-completions
        apiKeyEnv: STRATA_LOCAL_API_KEY
        baseURL: ${baseURL}
        models:
          - id: ${id}
            name: Fixture
            contextWindow: 64000
            input: [text]
            reasoningEfforts: {low: low, high: high}
`;
    const path = join(dir, 'cordis.patch.yml');
    if (!previous) {
      for (const injected of ['headers: {}', 'apiKey: NOT_A_SECRET', 'compat: !!js "false"']) {
        await writeFile(path, source.replace('displayName: Fixture', injected));
        await assert.rejects(resolveInstalledPolicy(policy, { env, home }), { code: 'DSH_ACP_PROVIDER_PATCH_INVALID_DOCUMENT' });
      }
    }
    await writeFile(path, source);
    const { launch } = restrictForCodex(await resolveInstalledPolicy(policy, { env, home }));
    assert.equal(JSON.parse(launch.env.DSH_ACP_DESKTOP_PROVIDERS)['strata-local'].baseURL, baseURL);
    assert(!Object.hasOwn(launch.env, 'SUB_API_KEY'));
    assert.notDeepEqual(previous, launch.providerRouteHashes);
    previous = launch.providerRouteHashes;
    const client = createAcpClient(launch, { timeoutMs: 30000 });
    try {
      stage = 'initialize'; await client.initialize();
      stage = 'session/new'; const { sessionId, configOptions } = await client.request(stage, { cwd, mcpServers: [] });
      const model = JSON.stringify(['strata-local', id]);
      const bound = await client.control('bind', { sessionId, cwd });
      assert.equal(bound.permissionMode, 'read-only');
      const receipt = await client.control('get', { sessionId, cwd });
      assert(Number.isSafeInteger(receipt.seq));
      assert.equal(receipt.authSeq, undefined);
      stage = 'catalog'; assert(JSON.stringify(configOptions).includes(id));
      stage = 'model'; const set = (configId, value) => client.request('session/set_config_option', {sessionId, configId, value});
      await set('model', model);
      stage = 'effort'; const selected = await set('reasoning_effort', 'high');
      const current = key => selected.configOptions.find(x => x.id === key)?.currentValue;
      assert.equal(current('model'), model); assert.equal(current('reasoning_effort'), 'high');
      stage = 'close'; await client.request('session/close', {sessionId});
      console.log({port, model, effort:'high', prompts:0, version:launch.runtimeVersion});
    } finally { await client.dispose(); }
  }
} catch (e) { console.error({stage, code:e.code, rpcCode:e.rpcCode}); process.exitCode=1; }
finally { await rm(home, { recursive:true, force:true }); }
