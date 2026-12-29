import { randomUUID } from 'node:crypto';
import { codexTaskText } from '../../integrations/acpx/codex-mode.mjs';
import { isPrivateUpdate, privateOrigin } from '../../integrations/acpx/public-update.mjs';
import { projectEvent, publicSelection } from '../../integrations/collab-core/projection.mjs';
import { turnCause } from '../../integrations/collab-core/error-codes.mjs';
import { createStreamRedactor, redactText } from '../../integrations/collab-core/stream-redaction.mjs';
import { decidePermission } from './approval-mode.mjs';
import { ownedPromptWindow, permissionFailure } from './permission-evidence.mjs';
import { createWindowsEvidence } from './windows-evidence.mjs';
export { withSessionLock } from './turn-lifecycle.mjs';

const failure = (code, message = code) => Object.assign(new Error(message), { code });
const tool = type => type === 'tool_call' || type === 'tool_call_update';
const delta = text => ({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text });
const size = item => Buffer.byteLength(JSON.stringify(item));

export function sanitizeEvent(event) {
  if (!event || privateOrigin(event)) return null;
  const { type } = event;
  if (type === 'text_delta') return event.stream === 'output' && event.tag === 'agent_message_chunk' &&
    typeof event.text === 'string' ? delta(redactText(event.text)) : null;
  const fields = tool(type) ? ['tag', 'status', 'toolCallId', 'kind'] : type === 'status' ? ['tag', 'status']
    : type === 'turn_result' ? ['status', 'stopReason'] : null;
  if (!fields) return null;
  const out = { type };
  for (const key of fields) if (typeof event[key] === 'string') {
    const value = redactText(event[key]);
    out[key] = value.slice(0, 160);
    if (value.length > 160) out.truncated = true;
  }
  if (type === 'turn_result' && event.backendReported === true) out.backendReported = true;
  return out;
}

// Synchronous ACP intake, one asynchronous writer. In-flight items count against
// both budgets; a timed-out acknowledgement is never retried.
function eventSink({ onEvents, onEvent, sinkTimeoutMs = 7500, sinkFinishMs = 30000, signal }) {
  const queue = [];
  const { promise: halted, resolve: halt } = Promise.withResolvers();
  let count = 0, bytes = 0, dropped = 0, worker, code, stopped, timer, wake, finishing, windowMs = 0;
  function stop(reason) {
    code ??= reason;
    stopped = true;
    halt();
    wake?.();
    queue.length = 0;
    clearTimeout(timer);
  }
  async function drain() {
    try {
      await new Promise(resolve => setImmediate(resolve));
      while (queue.length) {
        if (onEvents && windowMs && !finishing && count < 256 && bytes < 262144) {
          await new Promise(resolve => {
            wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
            timer = setTimeout(wake, windowMs);
          });
          if (stopped) break;
        }
        let n = 0, total = 0;
        while (n < queue.length && n < (onEvents ? 256 : 1) && (!n || total + queue[n].bytes <= 262144))
          total += queue[n++].bytes;
        const batch = queue.splice(0, n).map(item => item.event);
        const began = performance.now();
        timer = setTimeout(() => stop('EVENT_SINK_TIMEOUT'), sinkTimeoutMs);
        await (onEvents ? onEvents(batch) : onEvent(batch[0]));
        clearTimeout(timer);
        windowMs = performance.now() - began >= 1000 ? 120 : 35;
        bytes -= total; count -= n;
        if (queue.length) await new Promise(resolve => setImmediate(resolve));
      }
    } catch { stop('EVENT_SINK_FAILED'); }
    finally { worker = null; }
  }
  return {
    push(event) {
      if (stopped || (!onEvent && !onEvents)) return;
      const length = size(event);
      if (count >= 16384 || bytes + length > 8 * 1024 * 1024) {
        code ??= 'EVENT_SINK_OVERFLOW'; dropped++; return;
      }
      queue.push({ event, bytes: length });
      count++; bytes += length;
      if (count >= 256 || bytes >= 262144) wake?.();
      worker ??= drain();
    },
    async finish() {
      finishing = true;
      wake?.();
      if (worker && !stopped) {
        let abortTimer;
        const expire = () => stop('EVENT_SINK_DRAIN_LIMIT');
        const abort = () => { abortTimer = setTimeout(expire, 2000); };
        if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
        const drainTimer = setTimeout(expire, sinkFinishMs);
        await Promise.race([worker, halted]);
        clearTimeout(drainTimer); clearTimeout(abortTimer);
        signal?.removeEventListener('abort', abort);
      }
      return code ? { eventWarning: `Public event delivery incomplete (${code}).`,
        eventGap: { code, droppedEvents: stopped ? null : dropped, deliveryUncertain: true } } : {};
    },
  };
}

export function createTurnCollector(input) {
  const sink = eventSink(input), stream = createStreamRedactor(), hidden = new Set(), trace = [];
  const permissionStats = { requested: 0, approved: 0, denied: 0, cancelled: 0 };
  const windowsEvidence = createWindowsEvidence();
  let sessionId, promptId, window, active = false, cancelled = false, toolFailed = false, text = '', rawBytes = 0, traceBytes = 2, truncated = false;
  function publish(event) {
    const item = { ...event };
    if (item.text?.length > 1024) { item.text = item.text.slice(0, 1024); item.truncated = true; }
    const length = size(item) + 1;
    while (trace.length >= 256 || traceBytes + length > 65536) {
      truncated = true;
      traceBytes -= size(trace.shift()) + 1;
    }
    trace.push(item); traceBytes += length;
    truncated ||= !!item.truncated;
    sink.push(event);
  }
  function append(part) {
    if (!part) return;
    text += part;
    publish(delta(part));
  }
  function push(event, privateEvent = privateOrigin(event)) {
    if (tool(event.type)) {
      const key = typeof event.toolCallId === 'string' ? event.toolCallId.slice(0, 160) : null;
      if (hidden.size >= 16384 || hidden.has(key)) return;
      if (privateEvent && key !== null) hidden.add([...key].join(''));
    }
    if (privateEvent) return;
    if (event.type === 'text_delta') {
      if (event.stream !== 'output' || event.tag !== 'agent_message_chunk') return;
      rawBytes += Buffer.byteLength(event.text);
      if (rawBytes > 16 * 1024 * 1024) throw failure('OUTPUT_LIMIT');
      return append(stream.push(event.text));
    }
    const safe = sanitizeEvent(event);
    if (safe && projectEvent(safe)?.kind === 'tool.failed') toolFailed = true;
    if (safe) publish(safe);
  }
  function onFrame(frame, direction) {
    if (direction === 'outbound' && frame.method === 'session/prompt') {
      promptId = frame.id;
      if (frame.jsonrpc === '2.0') window = ownedPromptWindow(frame.params.sessionId);
    }
    const visible = window?.observe(frame, direction);
    if (!active || direction !== 'inbound') return;
    if (frame.id === promptId && !frame.method) active = false;
    if (visible === false || frame.method !== 'session/update' || frame.id !== undefined || frame.params?.sessionId !== sessionId) return;
    const u = frame.params.update, tag = u?.sessionUpdate, secret = isPrivateUpdate(frame);
    if (tool(tag)) {
      if (typeof u.toolCallId === 'string' && u.toolCallId.length <= 160) windowsEvidence.observe(frame, secret || hidden.has(u.toolCallId));
      push({ type: 'tool_call', tag, kind: u.kind, status: u.status, toolCallId: u.toolCallId }, secret);
    } else if (!secret && tag === 'agent_message_chunk' && u.content?.type === 'text') push(delta(u.content.text));
    else if (!secret && ['current_mode_update', 'config_option_update', 'plan'].includes(tag)) push({ type: 'status', tag });
  }
  function onPermission(params) {
    if (!active || cancelled || params?.sessionId !== sessionId || input.signal?.aborted) return decidePermission('deny-all', params);
    const result = decidePermission(input.permissions ?? 'approve-reads', params);
    permissionStats.requested++; permissionStats[result.decision]++;
    return result;
  }
  async function finish(stopReason) {
    active = false;
    append(stream.finish());
    if (stopReason) publish({ type: 'turn_result', status: stopReason === 'end_turn' ? 'completed' : 'cancelled',
      stopReason, backendReported: true });
    const counts = {};
    for (const event of trace) counts[event.type] = (counts[event.type] ?? 0) + 1;
    return { traceAvailable: true, trace, summary: { eventCount: trace.length, counts, truncated }, ...await sink.finish() };
  }
  return { onFrame, onPermission, permissionStats, windowsEvidence, push, finish, cancelling() { cancelled = true; },
    written(id) { sessionId = id; active = true; window?.written(); },
    corroborated(reason) {
      // The native policy uses a cancelled option for a deliberate denial.
      const totals = { ...permissionStats, cancelled: permissionStats.denied, denied: 0 };
      const stats = window?.scopedStats(totals, reason);
      return !window || stats?.requested === totals.requested;
    },
    get text() { return text; }, get toolFailed() { return toolFailed; } };
}

// Only whole, model-specific diagnostic envelopes override an ordinary reply.
function codexRefusal(text, model) {
  if (!model || text.length > 2048) return;
  const warning = `Warning: Model metadata for \`${model}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`;
  const body = text.trim().replaceAll('\r\n', '\n');
  const message = body.startsWith(warning + '\n') ? body.slice(warning.length).trimStart() : body;
  if (message === `The '${model}' model is not supported when using Codex with a ChatGPT account.`) return 'MODEL_UNSUPPORTED';
  if (/^(?:The )?selected model is at capacity\. Please try a different model\.$/i.test(message)) return 'MODEL_AT_CAPACITY';
}

// Cancellation is a notification. Only a scoped prompt reply can confirm it.
export async function executeTurn({ client, input, record, selection, permissions = input.permissions,
  collector = createTurnCollector({ ...input, permissions }),
  permissionStats = collector.permissionStats, windowsEvidence = collector.windowsEvidence }) {
  const { recordId, nativeSessionId, agentSessionId } = record;
  const { signal, executionTimeout, requestId = randomUUID() } = input;
  const reportedSelection = publicSelection(selection.reportedSelection ?? selection.selection);
  let timer, grace, interrupted, stopReason, error, evidence;
  const { promise: deadline, reject: rejectTimeout } = Promise.withResolvers();
  function interrupt(code) {
    if (interrupted) return;
    interrupted = code;
    collector.cancelling();
    grace = setTimeout(() => rejectTimeout(failure(code)), input.cancelGraceMs ?? 5000);
    try { Promise.resolve(client.cancel(nativeSessionId)).catch(() => rejectTimeout(failure(code))); }
    catch { rejectTimeout(failure(code)); }
  }
  const abort = () => interrupt('ABORTED');
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    if (executionTimeout > 0) timer = setTimeout(() => interrupt('EXECUTION_TIMEOUT'), executionTimeout * 1000);
    const result = await Promise.race([client.prompt({ sessionId: nativeSessionId,
      text: input.backend === 'codex' ? codexTaskText(input.prompt) : input.prompt,
      onWritten() {
        collector.written(nativeSessionId);
        try { Promise.resolve(input.onSelection?.(reportedSelection && { ...reportedSelection })).catch(() => {}); } catch { /* observer only */ }
      } }), deadline]);
    if (!['end_turn', 'cancelled'].includes(result?.stopReason) ||
        (result.status !== undefined && result.status !== (result.stopReason === 'end_turn' ? 'completed' : 'cancelled')))
      throw failure('TURN_INCOMPLETE');
    stopReason = result.stopReason;
  } catch (cause) { error = cause instanceof Error ? cause : failure('TURN_INCOMPLETE'); }
  finally {
    clearTimeout(timer); clearTimeout(grace);
    signal?.removeEventListener('abort', abort);
    evidence = await collector.finish(stopReason);
  }
  const { text, toolFailed } = collector;
  if (error) throw Object.assign(error, { details: { ...evidence, partialText: text.slice(-16000) } });
  const base = { requestId, recordId, nativeSessionId, agentSessionId, stopReason, reportedSelection,
    model: selection.selection?.model, configOptions: selection.configOptions, configurationValidation: 'native-config-receipt', ...evidence };
  const denied = collector.corroborated(stopReason) && permissionFailure(permissionStats);
  if (stopReason === 'cancelled') {
    if (interrupted) return { ...base, ok: false, text: '', status: 'cancelled', cancellationConfirmed: true };
    const code = denied === 'PERMISSION_DENIED' ? 'TURN_CANCELLED_AFTER_DENIAL' : 'TURN_CANCELLED';
    const causeCode = turnCause(code, windowsEvidence.cause());
    return { ...base, ok: false, text: '', status: 'failed', error: { code, ...(causeCode && { details: { causeCode } }) } };
  }
  const refusal = input.backend === 'codex' && codexRefusal(text, base.model);
  if (refusal) return { ...base, ok: false, text: '', status: 'failed', error: { code: refusal } };
  const taskFailure = !text.trim() && (denied || (toolFailed ? 'TOOL_FAILED_NO_ANSWER' : 'EMPTY_RESPONSE'));
  return { ...base, ok: true, text: text.slice(-64000), truncated: text.length > 64000, ...(taskFailure && { taskFailure }) };
}

// Adapter for callers supplying an already-owned async event source.
export async function sharedSend(input, { runtime, sinkTimeoutMs, sinkFinishMs } = {}) {
  if (input.record?.state === 'unknown') throw failure('SESSION_OUTCOME_UNKNOWN', 'Session is in unknown state');
  if (!runtime) throw failure('SESSION_MISMATCH');
  const collector = createTurnCollector({ ...input, sinkTimeoutMs, sinkFinishMs });
  const record = { recordId: input.record.acpxRecordId, nativeSessionId: input.record.acpSessionId };
  let turn;
  const client = {
    async prompt({ text, onWritten }) {
      turn = runtime.startTurn({ text, signal: input.signal, requestId: input.requestId });
      const collect = async () => {
        await turn.promptStarted;
        onWritten();
        let count = 0;
        for await (const event of turn.events) {
          if (++count % 64 === 0) await new Promise(resolve => setImmediate(resolve));
          collector.push(event);
        }
      };
      const [result] = await Promise.all([turn.result, collect()]);
      if (result.status !== 'completed') throw failure('TURN_INCOMPLETE');
      return result;
    },
    cancel: () => turn.cancel(),
  };
  try { return await executeTurn({ client, input, record, selection: {}, collector }); }
  finally { await runtime.shutdown(); }
}
