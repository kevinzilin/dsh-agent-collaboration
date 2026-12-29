// Opt-in integration. Use an explicit codex.exe, an owned temporary CODEX_HOME,
// no login, no other MCP servers, and a non-routable model provider. No turns.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { desktopTools } from '../antigravity-codex-mcp/desktop-tools.mjs';

const exe = process.argv[2];
assert.ok(isAbsolute(exe ?? ''), 'Supply the absolute path to the Codex executable.');
const here = dirname(fileURLToPath(import.meta.url));
const tmp = await realpath(tmpdir());
const root = await mkdtemp(join(tmp, 'codex-dsh-discovery-'));
let child, rl, exit;
try {
  const skill = join(root, 'skills', 'dsh-collaboration');
  await mkdir(skill, { recursive: true });
  await copyFile(join(here, 'SKILL.md'), join(skill, 'SKILL.md'));
  await writeFile(join(root, 'config.toml'), [
    'model_provider = "fixture"', 'model = "fixture"', '[model_providers.fixture]', 'name = "fixture"',
    'base_url = "http://127.0.0.1:1/v1"', 'wire_api = "responses"',
    '[mcp_servers.dsh]', `command = ${JSON.stringify(process.execPath)}`, `args = ${JSON.stringify([join(here, 'server.mjs')])}`, `cwd = ${JSON.stringify(here)}`,
    'default_tools_approval_mode = "writes"', 'env_vars = ["SUB_API_KEY", "STRATA_LOCAL_API_KEY"]',
    '[mcp_servers.dsh.env]', `DSH_COLLAB_ROOT = ${JSON.stringify(join(root, 'jobs'))}`,
    `DSH_ACP_CONFIG = ${JSON.stringify(join(root, 'missing-policy.json'))}`, '',
  ].join('\n'));
  const env = { CODEX_HOME: root, USERPROFILE: root, HOME: root };
  for (const key of ['PATH','SystemRoot','WINDIR','TEMP','TMP','PATHEXT','COMSPEC','LOCALAPPDATA','APPDATA']) if (process.env[key]) env[key] = process.env[key];
  child = spawn(exe, ['app-server', '--strict-config', '--listen', 'stdio://'], { cwd: tmp, env, windowsHide: true, stdio: ['pipe','pipe','ignore'] });
  exit = once(child, 'exit');
  rl = createInterface({ input: child.stdout });
  let id = 0;
  const send = data => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  function request(method, params) {
    const current = ++id;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error(`No ${method} response`)), 25000);
      const listener = line => {
        const msg = JSON.parse(line);
        if (msg.id !== current || msg.method) return;
        clearTimeout(timeout); rl.off('line', listener);
        if (msg.error) reject(Error(`${method}: ${msg.error.code}`)); else resolve(msg.result);
      };
      rl.on('line', listener); send({ id: current, method, params });
    });
  }
  await request('initialize', { clientInfo: { name: 'dsh_smoke', version: '1' }, capabilities: { experimentalApi: true } });
  send({ method: 'initialized' });
  const list = await request('mcpServerStatus/list', { limit: 50 });
  const catalog = list.data.find(row => row.name === 'dsh')?.tools;
  const opener = catalog?.collab_open_monitor;
  assert.equal(opener?.title, '协作监控');
  assert.equal(opener._meta.ui.resourceUri, 'ui://collab/monitor.html');
  assert.deepEqual(opener._meta['openai/ui'].entrypoints.map(e => e.type), ['global', 'thread']);
  assert.equal(opener._meta['openai/ui'].preferredModelDisplayMode, 'fullscreen');
  // A global launch must be able to load the panel without an existing chat.
  const page = await request('mcpServer/resource/read', { server: 'dsh', uri: opener._meta.ui.resourceUri });
  assert.equal(page.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(page.contents[0].text, /collab_app_snapshot/);
  const tools = Object.keys(catalog);
  // The host may omit tools with ui.visibility=['app'] from its model catalog.
  const appOnly = new Set(['collab_app_snapshot', 'collab_app_events']);
  assert.deepEqual(tools.filter(name => !appOnly.has(name)).sort(), [
    'delegate_to_dsh', 'dsh_session', 'delegate_to_antigravity', 'antigravity_session',
    'collab_access', 'collab_inspect', 'collab_check_workspace', 'collab_open_monitor',
    'collab_status', 'collab_result', 'collab_events', 'collab_wait', 'collab_cancel',
    ...desktopTools.map(tool => tool.name),
  ].sort());
  const skills = await request('skills/list', { cwds: [root], forceReload: true });
  assert.ok(skills.data.some(entry => entry.skills.some(s => s.name === 'dsh-collaboration' && s.enabled !== false)));
  console.log({ codexMcpTools: tools.length, skill: 'dsh-collaboration', isolated: true, modelTurns: 0 });
} finally {
  rl?.close();
  if (child?.pid) {
    child.stdin.end(); const stop = setTimeout(() => child.kill(), 4000);
    try { await exit; } finally { clearTimeout(stop); }
  }
  assert.ok(dirname(root) === tmp && root.startsWith(join(tmp, 'codex-dsh-discovery-')));
  await rm(root, { recursive: true, force: true, maxRetries: 16 });
}
