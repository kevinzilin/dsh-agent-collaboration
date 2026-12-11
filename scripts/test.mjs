import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const directories = ['integrations/acpx', 'integrations/antigravity-codex-mcp', 'integrations/collab-core', 'integrations/collab-monitor-reader', 'integrations/collab-monitor-ui', 'integrations/dsh-acp', 'plugins/persistent-agents', 'plugins/external-agent-routing', 'plugins/collaboration-monitor', 'plugins/desktop-collaboration-bridge', 'plugins/native-acp-control'];
const tests = directories.flatMap(dir => readdirSync(resolve(root, dir)).filter(name => name.endsWith('.test.mjs')).map(name => `${dir}/${name}`));
const result = spawnSync(process.execPath, ['--test', ...tests], { cwd: root, stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
process.exitCode = result.status ?? 1;
