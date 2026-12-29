import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const ux = process.argv[2] === '--monitor-ux';
function run(args, env = {}) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' } });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
if (ux && run(['scripts/build-monitor-client.mjs', '--check'])) process.exit(1);
const directories = ['integrations/acpx', 'integrations/antigravity-codex-mcp', 'integrations/collab-core', 'integrations/collab-monitor-reader', 'integrations/collab-monitor-ui', 'integrations/dsh-acp', 'plugins/persistent-agents', 'plugins/external-agent-routing', 'plugins/collaboration-monitor', 'plugins/desktop-collaboration-bridge', 'plugins/native-acp-control'];
directories.push('integrations/codex-dsh-mcp', 'integrations/collaboration-mcp-core', 'plugins/agent-collaboration');
const tests = directories.flatMap(dir => readdirSync(resolve(root, dir)).filter(name => name.endsWith('.test.mjs')).map(name => `${dir}/${name}`));
// Never let a missing fixture fall through to the operator's sessions or auth.
const home = mkdtempSync(resolve(tmpdir(),'collab-offline-'));
try {
  process.exitCode=run(['--test', ...tests], { HOME:home, USERPROFILE:home, CODEX_HOME:resolve(home,'.codex'),
    DSH_COLLAB_ROOT:resolve(home,'.acpx','collaboration-v1') });
} finally {
  rmSync(home,{recursive:true,force:true});
}
if (!process.exitCode && ux) process.exitCode=run(['scripts/check-monitor-ux.mjs', ...process.argv.slice(3)]);
