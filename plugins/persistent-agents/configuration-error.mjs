import { CONFIGURATION_CAUSE_CODES, CONFIGURATION_PHASES, publicConfigurationFailureDetails } from '../../integrations/collab-core/projection.mjs';

const causeCodes = new Set(CONFIGURATION_CAUSE_CODES);
const phases = new Set(CONFIGURATION_PHASES);

/** Safe diagnostics only; callers retain their existing failed/unknown controls.
 * Read exact top-level native metadata, never message, cause, stack or raw data.
 * ACPX operational errors use detailCode/outputCode instead of Error.code.
 */
export function normalizeConfigurationFailure(error, phase, acknowledged) {
  let causeCode = 'UNKNOWN';
  for (const field of ['detailCode', 'code', 'outputCode']) {
    const value = error?.[field];
    if (causeCodes.has(value)) { causeCode = value; break; }
  }
  return publicConfigurationFailureDetails({
    causeCode,
    phase: phases.has(phase) ? phase : 'unknown',
    acknowledged,
  });
}
