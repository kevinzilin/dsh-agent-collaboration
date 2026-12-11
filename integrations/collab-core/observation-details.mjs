// Read-only, bounded explanation of an already validated snapshot. Never persist
// this derived view or expose warning text, result text, error messages or traces.
const codes = new Set(['SINK_TIMEOUT', 'SINK_ERROR', 'SINK_OVERFLOW', 'EVENT_SINK_TIMEOUT', 'EVENT_SINK_FAILED', 'EVENT_SINK_OVERFLOW', 'EVENT_SINK_DRAIN_LIMIT', 'EVENT_DELIVERY_GAP', 'EVENT_LIMIT', 'INCOMPLETE_JOURNAL', 'OWNER_UNAVAILABLE', 'SOURCE_TRUNCATED']);
const nat = value => Number.isSafeInteger(value) && value >= 0;
const emptyFinal = () => ({ availability: 'unknown', sourceTruncated: null, characters: null });
export function publicObservationDetails(value) {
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
  return { schemaVersion: 1, sourceGap: value.sourceGap === true, reasons, reasonUnknown: value.reasonUnknown === true || (value.sourceGap === true && !reasons.length), final, snapshotRetention: value.snapshotRetention === true };
}

export function summarizeSnapshot(snapshot, observedJob = snapshot?.job) {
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
  if (observedJob?.observationNote === 'Owner PID is gone; read-only observation did not reconcile the journal.') add('OWNER_UNAVAILABLE');
  if (result?.truncated === true) add('SOURCE_TRUNCATED');
  const sourceGap = observedJob?.observationGap === true || snapshot?.job?.observationGap === true || reasons.size > 0;
  // Core projectResult stores an explicit answer and only stores truncated when
  // true. Absence means "not marked truncated" ONLY on this actual result.
  const final = result && typeof result.answer === 'string' && result.answer.length > 0
    ? { availability: 'independently_saved', sourceTruncated: result.truncated === true, characters: result.answer.length }
    : { ...emptyFinal(), availability: result ? 'unavailable' : 'unknown' };
  return publicObservationDetails({ schemaVersion: 1, sourceGap, reasons: [...reasons.values()], reasonUnknown: sourceGap && !reasons.size, final, snapshotRetention: false });
}
