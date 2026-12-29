import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createCollaborationReader, createCollaborationService } from '../../integrations/collab-core/index.mjs';

const fault = (code, message) => Object.assign(new Error(message), { code });

// First turns use a dedicated connection. Only the owning executor can cancel
// its prompt. Caller identity comes from the adapter, never the wire or label.
export async function cancelActiveJob({ backend, cwd, session, signal }, {
  sourceBackend = 'dsh', root = process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1'),
  createService = createCollaborationService,
} = {}) {
  if (!isAbsolute(cwd)) throw fault('INVALID_INPUT', 'Absolute project cwd required.');
  cwd = resolve(cwd);
  const canAccess = job => job.sourceBackend === sourceBackend && job.transport === 'acp' &&
    job.backend === backend && job.cwd === cwd && job.session === session;
  const reader = createCollaborationReader({ root, canAccess });
  const { jobs, partial } = await reader.list({
    limit: 2, authorize: job => ['accepted', 'running', 'cancelling'].includes(job.state),
  });
  if (partial || jobs.length > 1) throw fault('SESSION_STATUS_UNKNOWN', 'Cannot identify a unique active collaboration job.');
  if (!jobs.length) throw fault('NO_ACTIVE_JOB', 'No active collaboration job from this caller in this exact session.');

  let [job] = jobs;
  const service = createService({ root, canAccess, execute: () => { throw new Error('Cancellation cannot execute a prompt'); } });
  try {
    // Admission can advance to running before the CAS. Re-read only this job,
    // even if the next turn has already been admitted to the same session.
    while (job.state === 'accepted' || job.state === 'running') {
      signal?.throwIfAborted();
      try { job = await service.cancel(job.jobId, job.version); }
      catch (error) {
        if (error.code !== 'VERSION_CONFLICT') throw error;
        job = await service.status(job.jobId);
      }
    }
    const { jobId, version, state: jobState } = job;
    if (jobState !== 'cancelling' && jobState !== 'cancelled') {
      throw Object.assign(fault('NO_ACTIVE_JOB', 'Collaboration job ended before cancellation.'), { details: { jobId, version, jobState } });
    }
    return { ok: true, cancellationRequested: true, jobId, version, jobState };
  } finally { await service.close(); }
}
