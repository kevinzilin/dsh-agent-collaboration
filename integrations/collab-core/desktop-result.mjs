// Shared by the Host and the read-only owner monitor. Preserve the native
// turn/end reason in the journal. A failed task with a completed turn is
// the projection's explicit empty-reply signal, never inferred from old text.
export function desktopReplyDetails(job) {
  const details = {};
  for (const event of job.events) {
    if (event.kind === 'message.completed' && event.actor.role === 'assistant' && event.payload.truncated) details.truncated = true;
    if (job.state === 'failed' && event.kind === 'job.failed' && event.payload.reason === 'completed') details.failureCode = 'EMPTY_RESPONSE';
  }
  return details;
}
export function desktopResult(job) {
  if (job.state === 'accepted' || job.state === 'running') return null;
  const { truncated, failureCode } = desktopReplyDetails(job);
  const answer = job.events.filter(e => e.actor.role === 'assistant' && e.kind === 'message.completed').map(e => e.payload.text).join('\n');
  return { answer, verified: false, ...(truncated && { truncated }), ...(failureCode && { error: { code: failureCode } }),
    limitations: ['Only request-attributed public observations; no independent verification.',
      'Follow stops at a terminal outcome; later native history replacements are not reconciled.',
      ...(truncated ? ['Public assistant text was truncated.'] : []),
      ...(failureCode ? ['The native turn ended without a public answer.'] : []),
      ...(job.reason ? [job.reason] : [])] };
}
