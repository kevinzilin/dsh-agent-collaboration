#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { operatorProjectAccess } from '../integrations/collaboration-mcp-core/project-grants.mjs';

const usage = `Local operator only. Use a trusted terminal and a trusted copy of this script.
  node scripts/project-access.mjs list [--standalone]
  node scripts/project-access.mjs grant  [--standalone] --cwd <absolute-project> --from <source> --to <target> --scope <scope> --ttl-minutes <integer>
  node scripts/project-access.mjs revoke [--standalone] --cwd <absolute-project> --from <source> --to <target> --scope <scope>

Use --standalone only for the independent Codex / Antigravity MCP profile.

Backends: dsh, codex, antigravity. Specify two different backends.
  review   Any direction, 1–10080 minutes.
  develop  Any direction, 1–1440 minutes.
  full     dsh -> codex/antigravity only, 1–60 minutes. Unrestricted access is high risk.

Scopes are independent. Grant replaces only that exact path/direction/scope.
Expiry and revocation affect subsequent checks, not running tasks. Use the path
shown by list to revoke even if the project no longer exists. This is not an
isolation boundary against arbitrary code running as the same OS user.`;

const invalid = message => Object.assign(new Error(message), { code: 'INVALID_INPUT' });

function parse(argv) {
  const [action, ...args] = argv;
  const standalone = args[0] === '--standalone';
  if (standalone) args.shift();
  if (action === 'list' && !args.length) return { action, standalone };
  if (!['grant', 'revoke'].includes(action)) throw invalid('Use list, grant or revoke. See --help.');
  const fields = new Map([['--cwd', 'cwd'], ['--from', 'sourceBackend'], ['--to', 'backend'], ['--scope', 'scope']]);
  if (action === 'grant') fields.set('--ttl-minutes', 'ttlMinutes');
  const input = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = fields.get(args[i]), value = args[i + 1];
    if (!key || !value || value.startsWith('--')) throw invalid('Unknown, duplicate or incomplete project-access argument. See --help.');
    fields.delete(args[i]);
    if (key === 'ttlMinutes' && !/^[1-9]\d{0,4}$/.test(value)) throw invalid('Use a whole number of minutes.');
    input[key] = key === 'ttlMinutes' ? Number(value) : value;
  }
  if (fields.size) throw invalid('Missing required project-access arguments. See --help.');
  return { action, input, standalone };
}

async function terminalConfirmation(change) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(`\n${JSON.stringify(change, null, 2)}\n`);
    if (change.action === 'grant' && change.scope === 'full') process.stdout.write('WARNING: Full access may affect files and resources outside this project.\n');
    const phrase = `${change.action} ${change.scope} ${change.sourceBackend} to ${change.backend}`;
    return await terminal.question(`Type "${phrase}" to confirm: `) === phrase;
  } finally { terminal.close(); }
}

// Only offline JS tests can inject a separate root/confirmation. There is no
// command-line flag or environment switch for either one.
export async function runProjectAccess(argv, { root, confirm } = {}) {
  if (!argv.length || (argv.length === 1 && ['--help', '-h'].includes(argv[0]))) return usage;
  const { action, input, standalone } = parse(argv);
  return operatorProjectAccess(action, input, root === undefined ? terminalConfirmation : confirm, { root, standalone });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runProjectAccess(process.argv.slice(2));
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.code === 'INVALID_INPUT' || error.code === 'PROJECT_GRANTS_INVALID' ? error.message : 'Project-access operation failed. Check local state before retrying.');
    process.exitCode = 1;
  }
}
