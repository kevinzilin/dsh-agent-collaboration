import { isConfigurationCause, isConfigurationPhase, publicConfigurationFailureDetails } from '../../integrations/collab-core/projection.mjs';

export function classifyExternalError(value) {
  const text = typeof value === 'string' ? value : value?.message ?? value?.error?.message ?? value?.data?.details ?? String(value ?? '');
  if (/selected model is at capacity|model is at capacity/i.test(text)) return { code: 'MODEL_AT_CAPACITY', message: text };
  if (/401\s+unauthorized|missing bearer|authentication required|not authenticated/i.test(text)) return { code: 'AUTHENTICATION_FAILED', message: text };
  if (/no rollout found for thread id|no archived rollout found for thread id/i.test(text)) return { code: 'SESSION_ROLLOUT_MISSING', message: text };
  return null;
}

/** Safe diagnostics only; callers retain their existing failed/unknown controls.
 * Read exact top-level native metadata, never message, cause, stack or raw data.
 * ACPX operational errors use detailCode/outputCode instead of Error.code.
 */
export function normalizeConfigurationFailure(error, phase, acknowledged) {
  return publicConfigurationFailureDetails({
    causeCode: [error?.detailCode, error?.code, error?.outputCode].find(isConfigurationCause),
    phase: isConfigurationPhase(phase) ? phase : 'unknown',
    acknowledged,
  });
}
