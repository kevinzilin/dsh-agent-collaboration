#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { inspectBlockedChannels, unlockBlockedItems } from '../integrations/collab-core/unlock.mjs';

const help = [
  'Local operator recovery. Confirm the previous operation has stopped before archiving.',
  'node scripts/collab-unlock.mjs list [--root <dir>] [--dsh-sessions <dir>] [--json]',
  'node scripts/collab-unlock.mjs unlock (--job <id> | --channel <id> | --session <name> [--cwd <path>] [--backend <name>]',
  '    | --dsh-key <key> | --store-lock | --all-dead) [--root <dir>] [--dsh-sessions <dir>] [--yes] [--json]',
  'Dry-run by default. --yes archives evidence and releases the selected blocks. No prompt is resent.',
  '--all-dead includes both roots and the store lock. Live or unverifiable owners are protected.',
].join('\n');

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['-h', '--help'].includes(command) || args.includes('--help') || args.includes('-h')) return console.log(help);
  const string = { type: 'string' }, flag = { type: 'boolean' };
  const options = { root: string, 'dsh-sessions': string, json: flag };
  if (command === 'unlock') Object.assign(options, { job: string, channel: string, session: string, cwd: string,
    backend: string, 'dsh-key': string, 'store-lock': flag, 'all-dead': flag, yes: flag });
  else if (command !== 'list') throw new Error();
  const { values: v, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(v).length || Object.values(v).some(value => typeof value === 'string' && !value.trim())) throw new Error();
  const roots = { collabRoot: v.root && resolve(v.root), dshSessionsRoot: v['dsh-sessions'] && resolve(v['dsh-sessions']) };
  if (command === 'list') {
    const items = await inspectBlockedChannels(roots);
    if (v.json) console.log(JSON.stringify(items));
    else console.table(items);
    return;
  }
  const selector = { jobId: v.job, channelId: v.channel, session: v.session, dshKey: v['dsh-key'],
    includeStoreLock: v['store-lock'], allDead: v['all-dead'] };
  if (Object.values(selector).filter(Boolean).length !== 1 || ((v.cwd || v.backend) && !v.session)) throw new Error();
  const result = await unlockBlockedItems({ ...roots, selector: { ...selector, cwd: v.cwd, backend: v.backend }, dryRun: !v.yes });
  if (result.dryRun) result.hint = 'Dry-run only. Add --yes to archive the planned files.';
  console.log(JSON.stringify(result, null, v.json ? 0 : 2));
  if (!result.ok) process.exitCode = 1;
}

main().catch(error => {
  const code = error.code ?? 'INVALID_INPUT';
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, code }));
  else console.error(code + '. Check arguments and local state. See --help.');
  process.exitCode = 1;
});
