// Synthetic subprocess fixture: only writes to the temporary root given by tests.
import { writeFile } from 'node:fs/promises';
import { createCollaborationService } from './index.mjs';
const [root, report, mode, requestId = 'child'] = process.argv.slice(2);
const service = createCollaborationService({ root, execute: async (_, { signal }) => {
  if (mode === 'cancel') return new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'cancelled', cancellationConfirmed: true }), { once: true }));
  if (mode === 'hold') await new Promise(() => {});
  return { text: 'synthetic child answer' };
} });
try {
  const job = await service.send({ backend: 'codex', cwd: root, session: 'test', requestId, prompt: 'synthetic' });
  if (mode === 'hold' || mode === 'cancel') {
    await writeFile(report, JSON.stringify({ job }));
    if (mode === 'hold') setInterval(() => {}, 1000);
    else { await service.wait(job.jobId, 10000); await service.close(); }
  } else {
    await service.wait(job.jobId, 3000);
    await writeFile(report, JSON.stringify({ job: await service.status(job.jobId) }));
    await service.close();
  }
} catch (error) {
  await writeFile(report, JSON.stringify({ error: { code: error.code, message: error.message } }));
  await service.close();
}
