/**
 * Public projection of installed DSH 0.2.2-rc.5 follow frames, not raw passthrough.
 * Source evidence (under installed node_modules/@deepseek-ai):
 * dsh-api-session-controller/src/types.ts:460-470 native seq/time/data/surfaceOp;
 *   492-498 passive follow, 559-570 snapshot/event/assistant-stream frames.
 * dsh-session/src/types.ts:287-315 turn starts before queue claim, user/message;
 *   349-363 assistant/message {turn,step,message,stream,interrupted?};
 *   369-393 tool/call + tool/result; 206-234 exact turn-end reason kinds.
 * dsh-agent/src/types.ts:110-116 inbox splice has target/start/removedCount/inserted.
 * dsh-api-session-controller/src/types.ts:400-402 user source rpcId/principal.
 * dsh-llm/src/types.ts:68-78 text is public, reasoning is separate;
 *   496-508 raw stream chunks. dsh-llm/src/assistant-stream.ts:19-44 compact
 *   text-chunks / reasoning-chunks / tool-call-chunks / chunk envelopes.
 *
 * requestId is the NATIVE gateway rpcId, not the external client's original id.
 * Store only sanitized event facts; never retain raw payload/compact reasoning.
 * reset=true means replace the caller's projected window (snapshot/replacement).
 * event ids derive from native seq; callers must not append reset windows.
 * Completion requires matched consumed input + explicit same-turn/end completed,
 * no mixed user inputs, no interrupted answer and no attribution-blocking gap.
 * Ignored cursorless live frames set liveOmitted (not a durable/attribution gap).
 */
import { publicText } from '../../integrations/collab-core/projection.mjs';

// Redact before truncation so a cutoff cannot leave half of a known secret format.
// Best-effort common-token filtering is not comprehensive secret detection/DLP.
const publicBounded = text => { const clean = publicText(text); return { text: clean.slice(0, MAX_TEXT), truncated: clean.length > MAX_TEXT }; };
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const str = value => typeof value === 'string' ? value : '';
const MAX_TEXT = 100000, MAX_RECORDS = 10000;
const safeId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
// Explicit log-only producers in the installed 0.2.2-rc.5 sources:
// dsh-sandbox-policy/src/session-mode.ts:24-36; dsh-user-approval/src/index.ts:31-45;
// dsh-permission-presets/src/index.ts:45-53; dsh-session-title/src/index.ts:71-77;
// dsh-session-title-llm/src/index.ts:42-64. These do not alter the model surface
// or identify another human input. Drop their data, not their sequence position.
const ignored = new Set(['system/message', 'developer/message', 'request/header', 'request/context', 'model/selection', 'step/start', 'step/end', 'sandbox/mode', 'approval/policy', 'permission/preset', 'session/title', 'session/title-llm-request']);
// Explicit installed producers, not a generic !human exemption:
// dsh-agent-instructions/src/index.ts:194-202 (AGENTS instructions);
// dsh-skill/src/index.ts:140-157; dsh-tool-skill/src/index.ts:35-48;
// dsh-goal-round-driver/src/index.ts:190-195; dsh-time-context/src/index.ts:15-16.
// dsh-agent-loop/src/runtime-context.ts:14-24,164-179: loop-owned context snapshot.
const syntheticSources = new Set(['agent-instructions', 'skill-invocation', 'skill-catalog', 'goal', 'time-context', 'runtime-context']);

/** Extract only declared public text; compact fallback does not concatenate end-block duplicates. */
export function publicAssistantText(data) {
  if (Array.isArray(data?.message?.content)) {
    const texts = data.message.content.filter(block => obj(block) && block.type === 'text' && typeof block.text === 'string').map(block => block.text);
    return { ...publicBounded(texts.join('\n')), recognized: true };
  }
  if (!Array.isArray(data?.stream)) return { text: '', recognized: false, truncated: false };
  const blocks = new Map(), ends = new Map(); let recognized = false, malformed = false;
  for (const record of data.stream) {
    if (!obj(record)) { malformed = true; continue; }
    if (record.type === 'text-chunks') {
      if (!integer(record.index) || !Array.isArray(record.texts) || record.texts.some(text => typeof text !== 'string')) { malformed = true; continue; }
      recognized = true; blocks.set(record.index, (blocks.get(record.index) || '') + record.texts.join(''));
    } else if (record.type === 'chunk' && obj(record.chunk)) {
      const chunk = record.chunk;
      if (chunk.type === 'text-delta' && integer(chunk.index) && typeof chunk.text === 'string') { recognized = true; blocks.set(chunk.index, (blocks.get(chunk.index) || '') + chunk.text); }
      else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && integer(chunk.index) && typeof chunk.block.text === 'string') { recognized = true; ends.set(chunk.index, chunk.block.text); }
      else if (!['block-start', 'block-end', 'usage', 'finish', 'reasoning-delta', 'tool-call-delta'].includes(chunk.type)) malformed = true;
    } else if (!['reasoning-chunks', 'tool-call-chunks'].includes(record.type)) malformed = true;
  }
  for (const [index, text] of ends) blocks.set(index, text); // Assembled block replaces its deltas.
  const text = [...blocks].sort(([a], [b]) => a - b).map(([, value]) => value).join('\n');
  return { ...publicBounded(text), recognized: recognized || (!malformed && data.stream.length > 0), malformed };
}

export function createSessionProjection({ requestId, grantId }) {
  if (!safeId(requestId) || !safeId(grantId)) throw new TypeError('Native requestId and grantId required');
  let facts = new Map(), cursor = -1, gap = false, liveOmitted = false, prior = [], sessionId = null;
  const gaps = new Set();
  const markGap = reason => { gap = true; gaps.add(reason); };
  function source(message) {
    const s = message?.source;
    const human = s?.kind === 'user' || s?.kind === 'retry';
    if (!human && !syntheticSources.has(s?.kind)) markGap('unknown-user-source');
    const matches = human && s.rpcId === requestId && s.principal?.kind === 'collab-bridge' && s.principal.grantId === grantId;
    return { id: safeId(message?.id), human, matches, conflict: human && s.rpcId === requestId && !matches };
  }
  function sanitize(event) {
    if (!obj(event) || !integer(event.seq) || !integer(event.time) || event.time > 8640000000000000 || typeof event.type !== 'string' || !obj(event.data)) { markGap('invalid-event'); return null; }
    const f = { seq: event.seq, time: event.time, type: event.type }, d = event.data;
    if (obj(event.surfaceOp) && event.surfaceOp.op === 'replace') {
      if (!integer(event.surfaceOp.startSeq) || !integer(event.surfaceOp.endSeq) || event.surfaceOp.startSeq > event.surfaceOp.endSeq || event.surfaceOp.endSeq >= event.seq) markGap('invalid-replacement');
      else f.replace = { start: event.surfaceOp.startSeq, end: event.surfaceOp.endSeq };
    } else if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') markGap('invalid-surface-op');
    if (event.type === 'agent/inbox/spliced') {
      if (!['next-turn', 'next-step'].includes(d.target) || !integer(d.start) || !integer(d.removedCount ?? 0) || !Array.isArray(d.inserted)) { markGap('invalid-inbox'); return f; }
      Object.assign(f, { target: d.target, start: d.start, removed: d.removedCount ?? 0, canceled: d.outcome === 'canceled', inserted: d.inserted.map(source) });
    } else if (event.type === 'user/message') {
      Object.assign(f, source(d));
      if (f.matches && Array.isArray(d.content)) Object.assign(f, publicBounded(d.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')));
    } else if (['turn/start', 'turn/end'].includes(event.type)) {
      if (!integer(d.turn)) markGap('invalid-turn'); else f.turn = d.turn;
      if (event.type === 'turn/end') f.reason = ['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked'].includes(d.reason?.kind) ? d.reason.kind : 'unknown';
    } else if (event.type === 'assistant/message') {
      const extracted = publicAssistantText(d);
      if (!integer(d.turn) || !integer(d.step) || !extracted.recognized || extracted.malformed) markGap('unrecognized-assistant');
      Object.assign(f, { turn: d.turn, step: d.step, text: extracted.text, interrupted: d.interrupted === true, truncated: extracted.truncated });
    } else if (event.type === 'assistant/attempt') {
      // Failed/provisional attempts are not a committed public answer.
      liveOmitted = true;
    } else if (event.type === 'tool/call' || event.type === 'tool/result') {
      if (!integer(d.turn) || !integer(d.step)) markGap('invalid-tool');
      Object.assign(f, { turn: d.turn, step: d.step, failed: d.message?.isError === true });
      // Deliberately do not expose name, callId, arguments, result, meta or error reason.
    } else if (!ignored.has(event.type) && event.ignorable !== true) markGap('unknown-event');
    return f;
  }
  function project() {
    const attribution = { status: 'unseen', requestId, grantId, messageId: null, queuedSeq: null, consumedSeq: null, turn: null, mixed: false, gap };
    const events = [], inbox = { 'next-turn': [], 'next-step': [] }, humans = new Map();
    let currentTurn = null, state, interrupted = false;
    const emit = (f, kind, role, payload) => events.push({ id: `native:${f.seq}:${kind}`, nativeSeq: f.seq, kind, actor: { role }, payload, occurredAt: new Date(f.time).toISOString(), visibility: 'public' });
    for (const f of [...facts.values()].sort((a, b) => a.seq - b.seq)) {
      if (f.type === 'turn/start') { currentTurn = f.turn ?? null; humans.set(currentTurn, []); }
      if (f.type === 'agent/inbox/spliced' && f.inserted) {
        const list = inbox[f.target];
        // Partial baselines may start after queue insertion; don't invent removed identities.
        const removed = list.splice(Math.min(f.start, list.length), f.removed, ...f.inserted);
        for (const input of f.inserted) {
          if (input.conflict) { attribution.status = 'ambiguous'; }
          if (input.matches) {
            attribution.messageId ||= input.id; attribution.queuedSeq ??= f.seq;
            if (attribution.status === 'unseen') attribution.status = 'queued';
            emit(f, 'request.accepted', 'system', { state: 'accepted' });
          }
        }
        if (f.canceled && removed.some(input => input.matches) && attribution.consumedSeq === null) attribution.status = 'removed';
      }
      if (f.type === 'user/message' && f.human) {
        const inputs = humans.get(currentTurn) || []; inputs.push({ id: f.id, matches: f.matches }); humans.set(currentTurn, inputs);
        if (f.conflict) attribution.status = 'ambiguous';
        if (f.matches) {
          if (attribution.turn !== null && attribution.turn !== currentTurn) attribution.status = 'ambiguous';
          else if (attribution.status !== 'ambiguous') attribution.status = currentTurn === null ? 'ambiguous' : 'consumed';
          attribution.messageId ||= f.id; attribution.consumedSeq ??= f.seq; attribution.turn = currentTurn;
          if (f.text) emit(f, 'message.completed', 'user', { text: f.text, ...(f.truncated ? { truncated: true } : {}) });
          state = 'running';
        }
        if (attribution.turn !== null && currentTurn === attribution.turn && inputs.some(input => !input.matches)) attribution.mixed = true;
      }
      if (attribution.turn !== null && f.turn === attribution.turn && attribution.status === 'consumed') {
        if (f.type === 'assistant/message') {
          interrupted ||= f.interrupted;
          if (f.text) emit(f, 'message.completed', 'assistant', { text: f.text, ...(f.interrupted ? { interrupted: true } : {}), ...(f.truncated ? { truncated: true } : {}) });
        } else if (f.type === 'tool/call') emit(f, 'tool.started', 'assistant', { status: 'running' });
        else if (f.type === 'tool/result') emit(f, f.failed ? 'tool.failed' : 'tool.completed', 'assistant', { status: f.failed ? 'failed' : 'completed' });
        else if (f.type === 'turn/end') {
          state = gap || attribution.mixed || interrupted ? 'unknown' : ({ completed: 'completed', aborted: 'cancelled', blocked: 'failed', error: 'failed' })[f.reason] || 'unknown';
          emit(f, `job.${state}`, 'system', { state, reason: f.reason });
        }
      }
      if (f.type === 'turn/end' && f.turn === currentTurn) currentTurn = null;
    }
    if (attribution.status === 'ambiguous') state = 'unknown';
    if (gap && state === 'completed') state = 'unknown';
    // A shared turn cannot establish which output answers this external request.
    // Suppress its assistant/tool content rather than disclose another input's answer.
    const safeEvents = attribution.mixed || attribution.status === 'ambiguous' ? events.filter(event => event.actor.role !== 'assistant') : events;
    return { events: safeEvents, attribution, ...(state ? { state } : {}), cursor, gap, gaps: [...gaps], liveOmitted };
  }
  return {
    ingest(frame) {
      let reset = false;
      if (!obj(frame)) markGap('invalid-frame');
      else if (frame.type === 'assistant-stream') liveOmitted = true;
      else if (frame.type === 'snapshot') {
        if (!Array.isArray(frame.records) || !Number.isSafeInteger(frame.cursor) || frame.cursor < -1 || !safeId(frame.header?.id)) markGap('invalid-snapshot');
        else if (sessionId !== null && sessionId !== frame.header.id) markGap('session-changed');
        else {
          sessionId = frame.header.id; facts = new Map(); cursor = -1; gap = false; gaps.clear(); reset = true;
          if (frame.assistantStream !== undefined) liveOmitted = true;
          for (const record of frame.records) { if (record?.type === 'event') accept(record.event, true); else markGap('invalid-record'); }
          if (cursor !== frame.cursor) markGap('snapshot-cursor-gap');
          cursor = Math.max(cursor, frame.cursor);
        }
      } else if (frame.type === 'event') reset = accept(frame.event, false) || reset;
      else markGap('unknown-frame');
      const result = project();
      if (facts.size > MAX_RECORDS) markGap('window-limit');
      const currentIds = new Set(result.events.map(e => e.id));
      if (prior.some(event => !currentIds.has(event.id))) reset = true; // Later interleaving retracts uncertain assistant output.
      const oldIds = new Set(prior.map(e => e.id)); prior = result.events;
      return { ...result, events: reset ? result.events : result.events.filter(e => !oldIds.has(e.id)), reset };
    },
    snapshot() { return { ...project(), reset: true }; },
  };
  function accept(event, baseline) {
    const f = sanitize(event); if (!f) return false;
    if (f.seq <= cursor) return false;
    if (cursor !== -1 && f.seq !== cursor + 1) markGap('native-sequence-gap');
    if (!baseline && cursor === -1 && f.seq > 0) markGap('missing-baseline');
    cursor = f.seq;
    if (facts.size >= MAX_RECORDS) { markGap('window-limit'); return false; }
    if (f.replace) {
      let found = false;
      for (const [seq, old] of facts) if (seq >= f.replace.start && seq <= f.replace.end && ['user/message', 'assistant/message', 'tool/result', 'system/message'].includes(old.type)) { facts.delete(seq); found = true; }
      if (!found) markGap('replacement-outside-window');
      if (f.type === 'user/message') markGap('user-attribution-replacement');
    }
    facts.set(f.seq, f); return Boolean(f.replace);
  }
}
