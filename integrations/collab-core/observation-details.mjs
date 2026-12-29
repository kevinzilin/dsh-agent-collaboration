import { WORKSPACE_HEALTH_CODES, failureFields } from './error-codes.mjs';

// Read-only, bounded explanation of an already validated snapshot. Never persist
// this derived view or expose warning text, result text, error messages or traces.
const codes = new Set(['SINK_TIMEOUT', 'SINK_ERROR', 'SINK_OVERFLOW', 'EVENT_SINK_TIMEOUT', 'EVENT_SINK_FAILED', 'EVENT_SINK_OVERFLOW', 'EVENT_SINK_DRAIN_LIMIT', 'EVENT_DELIVERY_GAP', 'EVENT_LIMIT', 'INCOMPLETE_JOURNAL', 'OWNER_UNAVAILABLE', 'SOURCE_TRUNCATED']);
// Task failures are not delivery gaps. Never infer them from warnings or activity.
export const WINDOWS_GRANT_WARNING = 'WINDOWS_WORKSPACE_GRANT_DENIED: Windows blocked sandbox setup (Win32 5). At least one command did not start. Check workspace permissions before verifying again.';
const healthStatuses = new Set(['healthy', 'permission-blocked', 'runtime-error', 'unknown', 'not-applicable', 'unchecked', 'stale']);
const reviewVerdicts = ['pass', 'findings', 'insufficient'];
export function reviewVerdict(answer) {
  const text = answer.trimEnd();
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  return reviewVerdicts.find(value => lastLine === `[REVIEW:${value.toUpperCase()}]`);
}
// Date.parse alone accepts non-ISO text and normalizes impossible calendar dates.
function validCheckedAt(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return false;
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}
// The producer may hold private paths, error messages or identity/cache keys.
// Copy only own scalar data fields; never spread or stringify the input object.
export function publicWorkspaceHealth(value, backend) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const own = key => Object.getOwnPropertyDescriptor(value, key)?.value;
  const status = own('status');
  if (!healthStatuses.has(status)) return;
  const checkedAt = own('checkedAt'), code = own('code'), cached = own('cached'), promptSubmitted = own('promptSubmitted');
  // Codex/Antigravity results are not authoritative workspace probes. Keep a
  // bounded availability marker, but never let a backend-reported "healthy"
  // claim become evidence in either persistent history or monitor snapshots.
  if (status === 'healthy' && (backend === 'codex' || backend === 'antigravity')) {
    return { status: 'unchecked', code: 'EXTERNAL_PROBE_UNAVAILABLE', ...(typeof promptSubmitted === 'boolean' && { promptSubmitted }) };
  }
  return { status,
    ...(validCheckedAt(checkedAt) && { checkedAt }),
    ...(typeof cached === 'boolean' && { cached }),
    ...(WORKSPACE_HEALTH_CODES.includes(code) && { code }),
    ...(typeof promptSubmitted === 'boolean' && { promptSubmitted }) };
}
const nat = value => Number.isSafeInteger(value) && value >= 0;
const emptyFinal = () => ({ availability: 'unknown', sourceTruncated: null, characters: null });
export function publicObservationDetails(value, job) {
  if (!value || value.schemaVersion !== 1) return undefined;
  const reasons = [], seen = new Set();
  for (const row of Array.isArray(value.reasons) ? value.reasons.slice(0, 16) : []) {
    if (!codes.has(row?.code) || seen.has(row.code)) continue;
    seen.add(row.code);
    reasons.push({ code: row.code, droppedEvents: nat(row.droppedEvents) ? row.droppedEvents : null, deliveryUncertain: row.deliveryUncertain === true });
    if (reasons.length === 8) break;
  }
  const final = emptyFinal();
  if (value.final?.availability === 'independently_saved') {
    final.availability = 'independently_saved';
    final.sourceTruncated = typeof value.final.sourceTruncated === 'boolean' ? value.final.sourceTruncated : null;
    final.characters = nat(value.final.characters) ? value.final.characters : null;
  } else if (value.final?.availability === 'unavailable') final.availability = 'unavailable';
  const workspaceHealth = publicWorkspaceHealth(value.workspaceHealth, value.backend);
  return { schemaVersion: 1, sourceGap: value.sourceGap === true, reasons, reasonUnknown: value.reasonUnknown === true || (value.sourceGap === true && !reasons.length), final, snapshotRetention: value.snapshotRetention === true,
    ...(reviewVerdicts.includes(value.reviewVerdict) && { reviewVerdict: value.reviewVerdict }),
    ...(value.commandNotStarted === true && { commandNotStarted: true }),
    ...(workspaceHealth && { workspaceHealth }),
    ...failureFields(value.failureCode, value.failurePhase, value.failureCauseCode, job) };
}

// Only facts from the journal belong in a catalog entry. Owner liveness and
// the resulting observed state can change without a single byte changing.
export function snapshotEvidence(snapshot) {
  const result = snapshot?.result;
  const reasons = new Map();
  const add = (code, droppedEvents = null, deliveryUncertain = false) => {
    if (!codes.has(code) || reasons.size >= 8 && !reasons.has(code)) return;
    const previous = reasons.get(code);
    // The same terminal gap is also emitted as an event. Never add the two
    // counters (nor the prose warning that repeats it). Keep the largest report.
    reasons.set(code, { code, droppedEvents: nat(droppedEvents) ? Math.max(previous?.droppedEvents ?? 0, droppedEvents) : previous?.droppedEvents ?? null, deliveryUncertain: previous?.deliveryUncertain === true || deliveryUncertain === true });
  };
  const addGap = gap => { if (gap && codes.has(gap.code)) add(gap.code, gap.droppedEvents, gap.deliveryUncertain); };
  addGap(result?.eventGap);
  for (const event of snapshot?.events ?? []) {
    if (event?.kind !== 'observation.gap' || event.visibility !== 'public') continue;
    addGap(event.payload);
    // Exact producer-owned literals only. Arbitrary prose is never parsed or
    // reflected into the public contract, even if it resembles a known code.
    if (event.payload?.reason === 'Event limit reached; detailed events stopped. Final result remains separate.') add('EVENT_LIMIT');
    if (event.payload?.reason === 'Incomplete journal tail discarded; backend outcome cannot be inferred.') add('INCOMPLETE_JOURNAL');
    if (event.payload?.reason === 'Execution owner is gone; no automatic retry or lease release.') add('OWNER_UNAVAILABLE');
  }
  if (snapshot?.tail) add('INCOMPLETE_JOURNAL');
  // Core projectResult stores an explicit answer and only stores truncated when
  // true. Absence means "not marked truncated" ONLY on this actual result.
  // A metadata-only record intentionally omits the reply, not evidence of an empty answer.
  const final = snapshot?.job?.metadataOnly === true ? emptyFinal()
    : typeof result?.answer === 'string' && result.answer.trim()
      ? { availability: 'independently_saved', sourceTruncated: result.truncated === true, characters: result.answer.length }
      : { ...emptyFinal(), availability: result ? 'unavailable' : 'unknown' };
  return { reasons: [...reasons.values()], final, truncated: result?.truncated === true,
    reviewVerdict: final.sourceTruncated === false ? reviewVerdict(result.answer) : undefined,
    sourceGap: snapshot?.job?.observationGap === true,
    ...failureFields(result?.error?.code, result?.error?.details?.phase, result?.error?.details?.causeCode, snapshot?.job),
    workspaceHealth: snapshot?.job?.metadataOnly ? undefined : publicWorkspaceHealth(result?.workspaceHealth, snapshot?.job?.backend),
    grantWarning: Array.isArray(result?.warnings) && result.warnings.includes(WINDOWS_GRANT_WARNING) };
}

export function summarizeEvidence(evidence, observedJob) {
  const reasons = [...evidence.reasons];
  if (observedJob?.observationNote === 'Owner PID is gone; read-only observation did not reconcile the journal.') reasons.push({ code: 'OWNER_UNAVAILABLE' });
  if (evidence.truncated) reasons.push({ code: 'SOURCE_TRUNCATED' });
  const sourceGap = observedJob?.observationGap === true || evidence.sourceGap || reasons.length > 0;
  return publicObservationDetails({ schemaVersion: 1, sourceGap, reasons, final: evidence.final,
    reviewVerdict: observedJob?.state === 'completed' ? evidence.reviewVerdict : undefined,
    failureCode: evidence.failureCode, failurePhase: evidence.failurePhase, failureCauseCode: evidence.failureCauseCode,
    commandNotStarted: observedJob?.backend === 'dsh' && observedJob.transport === 'acp' && evidence.grantWarning,
    workspaceHealth: observedJob?.metadataOnly ? undefined : evidence.workspaceHealth, backend: observedJob?.backend }, observedJob);
}

export function summarizeSnapshot(snapshot, observedJob = snapshot?.job) {
  return summarizeEvidence(snapshotEvidence(snapshot), observedJob);
}
