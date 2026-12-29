import { redactText } from './stream-redaction.mjs';
import { publicWorkspaceHealth } from './observation-details.mjs';
import { turnCause, ERROR_CODES, TASK_FAILURE_CODES, CONFIGURATION_FAILURE_CODES, CONFIGURATION_CAUSE_CODES, CONFIGURATION_PHASES } from './error-codes.mjs';
export { ERROR_CODES, CONFIGURATION_CAUSE_CODES, CONFIGURATION_PHASES };
// Public projection is deny-by-default; it is not a general-purpose DLP system.
const TEXT_LIMIT = 1024 * 1024;
const safeId = value => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value) ? value : undefined;
const statuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
const toolKinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
export function publicText(value) {
  if (typeof value !== 'string') return undefined;
  // Defense in depth for common credential formats; arbitrary secrets in public
  // natural language cannot be identified reliably. Never accept raw/env/auth blobs.
  return redactText(value);
}
// Native identifiers only. Never serialize a provider route, config option or
// permission object, even when the adapter passes its full live selection.
export function publicSelection(value) {
  const selection = {};
  for (const key of ['model', 'reasoningEffort']) {
    const id = value?.[key];
    if (typeof id === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.:/+-]{0,255}$/u.test(id) &&
        !id.includes('://') && !/^[a-z]:\//i.test(id) && !/^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(id) &&
        publicText(id) === id) selection[key] = id;
  }
  return Object.keys(selection).length ? selection : undefined;
}
// The DSH selector is [provider, model]. Only adapt execution observations,
// never the native selector used for routing, request identity or resumption.
export function publicExecutionSelection(backend, value) {
  if (backend === 'dsh' && typeof value?.model === 'string' && value.model.startsWith('[')) {
    let selector;
    try { selector = JSON.parse(value.model); } catch { /* omit malformed model */ }
    const model = Array.isArray(selector) && selector.length === 2 &&
      typeof selector[0] === 'string' && selector[0].trim() ? selector[1] : undefined;
    return publicSelection({ model, reasoningEffort: value.reasoningEffort });
  }
  return publicSelection(value);
}
export function publicTurnModels(value, backend) {
  const models = {};
  for (const key of ['sender', 'declared', 'requested', 'reported']) {
    const selection = key === 'requested' || key === 'reported'
      ? publicExecutionSelection(backend, value?.[key]) : publicSelection(value?.[key]);
    if (selection) models[key] = selection;
  }
  return Object.keys(models).length ? models : undefined;
}
function textPayload(text) {
  const clean = publicText(text);
  if (clean === undefined) return null;
  return { text: clean.slice(0, TEXT_LIMIT), ...(clean.length > TEXT_LIMIT ? { truncated: true } : {}) };
}
function forbidden(event) {
  return [event.stream, event.tag, event.type, event.kind, event.channel, event.visibility, event.role, event.actor?.role, event.meta?.origin, event.meta?.kind, event.meta?.source].some(value =>
    typeof value === 'string' && /thought|reasoning|analysis|private|unknownraw/i.test(value));
}
export function projectEvent(event) {
  if (!event || typeof event !== 'object' || forbidden(event)) return null;
  if (event.type === 'text_delta' && event.stream === 'output' && event.tag === 'agent_message_chunk') {
    const payload = textPayload(event.text);
    return payload && { kind: 'message.delta', role: 'assistant', payload };
  }
  if (event.visibility === 'public' && ['message.started', 'message.delta', 'message.completed', 'message.corrected'].includes(event.kind) && event.actor?.role === 'assistant') {
    const payload = textPayload(event.payload?.text);
    return payload && { kind: event.kind, role: 'assistant', ...(safeId(event.messageId) ? { messageId: event.messageId } : {}), payload };
  }
  // ACP tool activity intentionally omits title, input, output, content and rawInput.
  // These fields can contain credentials or private reasoning, not just tool labels.
  const native = ['tool_call', 'tool_call_update'].includes(event.type);
  const canonical = event.visibility === 'public' && ['tool.started', 'tool.updated', 'tool.completed', 'tool.failed'].includes(event.kind);
  if (native || canonical) {
    const source = canonical ? event.payload : event;
    const toolCallId = safeId(event.toolCallId);
    if (!source || !toolCallId) return null;
    const payload = {};
    if (statuses.has(source.status)) payload.status = source.status;
    if (toolKinds.has(source.kind) && source.kind !== 'think') payload.toolKind = source.kind;
    if (Number.isInteger(source.exitCode) && source.exitCode >= -255 && source.exitCode <= 255) payload.exitCode = source.exitCode;
    if (source.kind === 'think') return null;
    const update = event.type === 'tool_call_update' || event.tag === 'tool_call_update';
    const nativeKind = source.status === 'completed' ? 'tool.completed' : source.status === 'failed' ? 'tool.failed' : update ? 'tool.updated' : 'tool.started';
    return { kind: canonical ? event.kind : nativeKind, role: 'assistant', toolCallId, payload };
  }
  return null;
}
export const FIRST_TURN_CORRECTION_WARNING='A new request initialized a different native thread after first-turn configuration failed. The rejected empty thread received no prompt.';
export function projectResult(value, backend) {
  const workspaceHealth = publicWorkspaceHealth(value?.workspaceHealth ?? value?.error?.details?.workspaceHealth, backend);
  // A rejected preflight has no assistant output. Do not treat launcher prose
  // as a public answer or a delivery warning; keep actual structured gaps.
  if (workspaceHealth?.promptSubmitted === false && (value?.ok === false || ['failed', 'unknown'].includes(value?.status))) {
    value = { eventGap: value.eventGap };
  }
  const answer = publicText(value?.text ?? value?.answer);
  const limitations = ['Tool activity is a schema-limited observation, not a complete audit or independent verification.', 'Public-text filtering is not comprehensive secret detection.'];
  const truncated = value?.truncated === true || (answer?.length ?? 0) > 16 * TEXT_LIMIT;
  if (truncated) limitations.push('Final answer was truncated at the producer or storage limit.');
  if (Array.isArray(value?.limitations)) limitations.push(...value.limitations.filter(v => typeof v === 'string').slice(0, 20).map(v => publicText(v).slice(0, 4000)));
  // Warnings are public adapter text; all arbitrary metadata, trace and errors are dropped.
  const warnings = Array.isArray(value?.warnings) ? value.warnings.filter(v => typeof v === 'string').slice(0, 20).map(v => publicText(v).slice(0, 4000)) : [];
  if(value?.initializationReason==='explicit-first-turn-correction')warnings.push(FIRST_TURN_CORRECTION_WARNING);
  // Producer-owned successful results may carry bounded public warnings. Error
  // paths are projected without their raw warning fields before reaching here,
  // so persistence failures cannot leak filesystem messages or private paths.
  for (const key of ['traceWarning', 'eventWarning']) if (typeof value?.[key] === 'string') warnings.push(publicText(value[key]).slice(0, 4000));
  const gap = value?.eventGap?.deliveryUncertain === true ? {
    code: ['SINK_TIMEOUT', 'SINK_ERROR', 'SINK_OVERFLOW', 'EVENT_SINK_TIMEOUT', 'EVENT_SINK_FAILED', 'EVENT_SINK_OVERFLOW', 'EVENT_SINK_DRAIN_LIMIT'].includes(value.eventGap.code) ? value.eventGap.code : 'EVENT_DELIVERY_GAP',
    droppedEvents: Number.isSafeInteger(value.eventGap.droppedEvents) && value.eventGap.droppedEvents >= 0 ? value.eventGap.droppedEvents : null,
    deliveryUncertain: true,
  } : undefined;
  return { answer: answer?.slice(0, 16 * TEXT_LIMIT) ?? '', limitations, ...(workspaceHealth && { workspaceHealth }), ...(truncated ? { truncated: true } : {}), ...(warnings.length ? { warnings } : {}), ...(gap ? { eventGap: gap } : {}) };
}
// acpx normalizes queue failures to RUNTIME. Only the structured detail
// distinguishes an ambiguous submission from a definite rejection.
const uncertainQueueCodes = new Set([
  'QUEUE_DISCONNECTED_BEFORE_ACK','QUEUE_DISCONNECTED_BEFORE_COMPLETION',
  'QUEUE_SUBMISSION_OUTCOME_UNKNOWN','QUEUE_ACK_MISSING','QUEUE_PROTOCOL_UNEXPECTED_RESPONSE',
  'QUEUE_PROTOCOL_MALFORMED_MESSAGE','QUEUE_PROTOCOL_INVALID_JSON',
]);
export function uncertainQueueCode(error) {
  return [error?.detailCode,error?.details?.detailCode,error?.code].find(code=>uncertainQueueCodes.has(code));
}
// Only the producer observes the full turn before bounding text. Never infer a
// failure from a redacted result, an empty compatibility record or tool history.
export function taskFailureCode(output) {
  if (output.stopReason !== 'end_turn' || !TASK_FAILURE_CODES.has(output.taskFailure)) return;
  const answers = [output.text, output.answer].filter(value => value != null);
  if (answers.length && answers.every(value => typeof value === 'string' && !value.trim())) return output.taskFailure;
}
const configurationCauses = new Set(CONFIGURATION_CAUSE_CODES);
const configurationPhases = new Set(CONFIGURATION_PHASES);
const configurationAcknowledgements = Object.freeze(['model', 'reasoning_effort']);
export function publicConfigurationFailureDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !configurationPhases.has(value.phase)) return undefined;
  return {
    causeCode: configurationCauses.has(value.causeCode) ? value.causeCode : 'UNKNOWN',
    phase: value.phase,
    acknowledged: configurationAcknowledgements.filter(key => Array.isArray(value.acknowledged) && value.acknowledged.includes(key)),
  };
}
export function validConfigurationFailureDetails(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 3 && Object.keys(value).every(key => ['causeCode', 'phase', 'acknowledged'].includes(key)) &&
    configurationCauses.has(value.causeCode) && configurationPhases.has(value.phase) &&
    Array.isArray(value.acknowledged) && value.acknowledged.length <= configurationAcknowledgements.length &&
    value.acknowledged.every(key => configurationAcknowledgements.includes(key)) && new Set(value.acknowledged).size === value.acknowledged.length;
}
export function publicFailureDetails(code, value) {
  if (CONFIGURATION_FAILURE_CODES.includes(code)) return publicConfigurationFailureDetails(value);
  const causeCode = turnCause(code, value?.causeCode);
  if (causeCode) return {causeCode};
}
export function validFailureDetails(code, value) {
  if (CONFIGURATION_FAILURE_CODES.includes(code)) return validConfigurationFailureDetails(value);
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 &&
    !!turnCause(code, value.causeCode);
}
// Worker boundaries drop private cleanup/queue objects. Preserve explicit
// settlement failures before falling back to a generic uncertain outcome.
const controlCodes = new Set(['CHANNEL_BUSY','SESSION_BUSY','SESSION_NOT_FOUND','SESSION_RETIRED','INVALID_INPUT',
  'MODEL_NOT_ALLOWED','CONFIGURATION_PARTIAL','CONFIGURATION_UNKNOWN','JOB_OUTCOME_UNCONFIRMED']);
export function operationCode(error, fallback) {
  const code = error?.code;
  if (code === 'CLEANUP_FAILED' || code === 'CLEANUP_TIMEOUT') return code;
  if (uncertainQueueCode(error) || error?.details?.cleanupErrors?.length) return 'SESSION_OUTCOME_UNKNOWN';
  return ERROR_CODES.has(code) || controlCodes.has(code) ? code : fallback;
}

export function publicOperationError(error, action) {
  const fallback = action === 'status' ? 'SESSION_STATUS_UNKNOWN' :
    action === 'configure' ? 'CONFIGURATION_FAILED' : 'EXECUTION_FAILED';
  const code = operationCode(error, fallback);
  const fallbackMessage = action === 'status'
    ? 'Session status could not be checked. Inspect the original session and its launcher.'
    : 'Operation not confirmed. Inspect the original job and session before making changes.';
  const {message, details} = projectFailure(code, error, fallbackMessage);
  const safe = {code, error:message, ...(details && {details})};
  // The DSH worker carries the durable receipt in its private error frame.
  if (action === 'send' && error?.details?.jobId) {
    const refs = {...details};
    for (const key of ['jobId','channelId','requestId']) {
      const id = safeId(error.details[key]);
      if (id) refs[key] = id;
    }
    if (['failed','cancelled','unknown'].includes(error.details.jobState)) refs.jobState = error.details.jobState;
    safe.details = refs;
  }
  return safe;
}

function failureMessage(code, details) {
  if (details?.causeCode === 'SESSION_JOURNAL_WRITE_FAILED')
    return 'Session journal write failed. Check the original task, free space and write access before resubmitting.';
  if (code === 'CLEANUP_FAILED' || code === 'CLEANUP_TIMEOUT')
    return 'Executor cleanup was not confirmed. Check the original job and process. Do not resubmit.';
  if (code === 'AGENT_STARTUP_FAILED' || code === 'AGENT_SPAWN_ENOENT') return 'Executor startup failed. Check the launcher and runtime installation.';
  if (code === 'AGENT_DISCONNECTED') return 'Executor disconnected. Check the original task before resubmitting.';
  if (code === 'SESSION_OWNER_ACTIVE') return 'Wait for the active owner or its idle lease to expire. Inspect the same session.';
  if (code === 'AUTHENTICATION_FAILED' || code === 'AUTH_REQUIRED') return 'Check sign-in for the original executor.';
  if (code === 'TURN_CANCELLED_AFTER_DENIAL' || code === 'TURN_CANCELLED')
    return 'The executor stopped this turn. Check activity and any changes already made.';
}

export function publicError(error) {
  const code = uncertainQueueCode(error) ? 'SESSION_OUTCOME_UNKNOWN' : ERROR_CODES.has(error?.code) ? error.code : 'EXECUTION_FAILED';
  return projectFailure(code, error, `Execution did not complete (${code}); private backend error details were not persisted.`);
}

function projectFailure(code, error, fallback) {
  // Windows grant denial can be reported both before a prompt and during a turn.
  if (code === 'WINDOWS_WORKSPACE_GRANT_DENIED') return { code, message: 'Windows denied sandbox workspace access (WINDOWS_WORKSPACE_GRANT_DENIED).' };
  if (code === 'CODEX_MODE_UNCONFIRMED') return { code, message: 'The Codex sandbox mode for this turn was not confirmed. No prompt was sent.' };
  if (TASK_FAILURE_CODES.has(code)) return { code, message: `Turn ended without a public answer (${code}).` };
  const details = error?.details?.metadataOnly ? undefined : publicFailureDetails(code, error?.details);
  return { code, message: failureMessage(code, details) ?? fallback, ...(details ? { details } : {}) };
}
