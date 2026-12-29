import { parseArgs } from 'node:util';
import { enqueueCodexNotification } from '../integrations/codex-dsh-mcp/notify.mjs';

const usage = `node scripts/check-codex-wakeup.mjs --thread <uuid> [--message <text>]
Sends one test notification to the specified Codex desktop thread.
Use non-sensitive text only. Exit 0 confirms CLI acceptance. Verify desktop delivery manually.
Without arguments or with --help, nothing is sent.`;

try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, thread: { type: 'string' }, message: { type: 'string' },
  } });
  if (values.help || !process.argv.slice(2).length) {
    console.log(usage);
  } else {
    await enqueueCodexNotification({
      threadId: values.thread,
      notifications: [{ jobId: 'wakeup-probe', state: 'completed', summary: values.message ?? 'Codex desktop wakeup test' }],
    });
    console.log(JSON.stringify({ exitCode: 0, queued: true }));
  }
} catch (error) {
  process.exitCode = Number.isInteger(error.code) && error.code > 0 ? error.code : 1;
  console.error(JSON.stringify({ exitCode: process.exitCode, queued: false, error: error.code ?? 'PROBE_FAILED' }));
}
