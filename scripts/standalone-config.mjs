// Print configuration fragments only. Never rewrite a user's MCP or ACPX config.
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAcpxPaths, resolveCodexLaunchPaths } from '../integrations/acpx/runtime-paths.mjs';

const agy = process.argv[2];
if (!isAbsolute(agy ?? '') || !/^agy(?:\.exe)?$/i.test(basename(agy)) || process.argv.length !== 3) {
  throw new Error('Usage: node scripts/standalone-config.mjs <absolute path to agy or agy.exe>');
}
if (!(await stat(agy)).isFile()) throw new Error('Expected the Antigravity executable.');
await access(agy, constants.X_OK);
resolveAcpxPaths();
resolveCodexLaunchPaths();
const node = process.execPath;
const integration = file => fileURLToPath(new URL('../integrations/' + file, import.meta.url));
const command = file => ({ command: node, args: [integration(file), '--standalone'] });
const codex = command('codex-dsh-mcp/server.mjs');
console.log('ACPX  ~/.acpx/config.json');
console.log(JSON.stringify({ agents: {
  codex: { argv: [node, integration('acpx/codex-launch.mjs')] },
  antigravity: { argv: [agy, 'acp'] },
} }, null, 2));
console.log('\nCodex  ~/.codex/config.toml\n[mcp_servers.codex-antigravity]');
console.log('command = ' + JSON.stringify(codex.command));
console.log('args = ' + JSON.stringify(codex.args));
console.log('\nAntigravity  mcp_config.json');
console.log(JSON.stringify({ mcpServers: { 'antigravity-codex': command('antigravity-codex-mcp/server.mjs') } }, null, 2));
