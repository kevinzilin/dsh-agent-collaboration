import { redactText } from './stream-redaction.mjs';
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
export const FIRST_TURN_CORRECTION_WARNING='An explicitly corrected first-turn selection initialized a new native thread. The rejected empty thread received no prompt.';
export function projectResult(value) {
  const answer = publicText(value?.text ?? value?.answer);
  const limitations = ['Tool activity is a schema-limited observation, not a complete audit or independent verification.', 'Public-text filtering is not comprehensive secret detection.'];
  const truncated = value?.truncated === true || (answer?.length ?? 0) > 16 * TEXT_LIMIT;
  if (truncated) limitations.push('Final answer was truncated at the producer or storage limit.');
  if (Array.isArray(value?.limitations)) limitations.push(...value.limitations.filter(v => typeof v === 'string').slice(0, 20).map(v => publicText(v).slice(0, 4000)));
  // Warnings are public adapter text; all arbitrary metadata, trace and errors are dropped.
  const warnings = Array.isArray(value?.warnings) ? value.warnings.filter(v => typeof v === 'string').slice(0, 20).map(v => publicText(v).slice(0, 4000)) : [];
  if(value?.initializationReason==='explicit-first-turn-correction')warnings.push(FIRST_TURN_CORRECTION_WARNING);
  for (const key of ['traceWarning', 'eventWarning']) if (typeof value?.[key] === 'string') warnings.push(publicText(value[key]).slice(0, 4000));
  const gap = value?.eventGap?.deliveryUncertain === true ? {
    code: ['SINK_TIMEOUT', 'SINK_ERROR', 'SINK_OVERFLOW', 'EVENT_SINK_TIMEOUT', 'EVENT_SINK_FAILED', 'EVENT_SINK_OVERFLOW', 'EVENT_SINK_DRAIN_LIMIT'].includes(value.eventGap.code) ? value.eventGap.code : 'EVENT_DELIVERY_GAP',
    droppedEvents: Number.isSafeInteger(value.eventGap.droppedEvents) && value.eventGap.droppedEvents >= 0 ? value.eventGap.droppedEvents : null,
    deliveryUncertain: true,
  } : undefined;
  return { answer: answer?.slice(0, 16 * TEXT_LIMIT) ?? '', limitations, ...(truncated ? { truncated: true } : {}), ...(warnings.length ? { warnings } : {}), ...(gap ? { eventGap: gap } : {}) };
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
export const ERROR_CODES = new Set(['CONFIGURATION_FAILED', 'MODEL_UNSUPPORTED', 'SESSION_LOCKED', 'SESSION_OWNER_ACTIVE', 'SESSION_STATUS_UNKNOWN', 'MODEL_AT_CAPACITY', 'AUTHENTICATION_FAILED', 'SESSION_ROLLOUT_MISSING', 'SESSION_MISMATCH', 'CONFIGURATION_MISMATCH', 'TIMEOUT', 'ABORTED', 'EXECUTION_TIMEOUT', 'SESSION_OUTCOME_UNKNOWN', 'CONFIGURATION_OUTCOME_UNKNOWN', 'CLEANUP_FAILED', 'CLEANUP_TIMEOUT', 'TURN_FAILED', 'TURN_INCOMPLETE', 'OUTPUT_LIMIT', 'ACPX_COMMAND_FAILED', 'DSH_ACP_CONFIG_REQUIRED', 'DSH_ACP_CONFIG_INVALID', 'DSH_ACP_POLICY_DENIED', 'DSH_ACP_POLICY_CHANGED', 'DSH_ACP_SESSION_BUSY', 'DSH_ACP_SESSION_RETIRED', 'DSH_ACP_OUTCOME_UNKNOWN', 'DSH_ACP_CONFIG_UNAVAILABLE', 'DSH_ACP_CONFIGURATION_MISMATCH', 'DSH_ACP_REQUEST_CONFLICT', 'DSH_ACP_LAUNCH_FAILED', 'DSH_ACP_CAPABILITY_MISSING', 'DSH_ACP_RPC_ERROR', 'DSH_ACP_PROTOCOL_ERROR', 'DSH_ACP_TURN_INCOMPLETE', 'DSH_ACP_CONTROL_UNKNOWN', 'DSH_ACP_DISCONNECTED', 'DSH_ACP_CLEANUP_UNKNOWN']);
// Diagnostic labels only: these MUST NOT decide retry, admission or success.
// Keep finite exact values; never derive labels from backend text or nested causes.
export const CONFIGURATION_CAUSE_CODES = Object.freeze([
  'UNKNOWN', 'SESSION_RESUME_REQUIRED', 'REQUESTED_MODEL_UNSUPPORTED', 'ACP_MODEL_UNSUPPORTED', -32602,
  'SESSION_MISMATCH', 'SESSION_OUTCOME_UNKNOWN', 'CONFIGURATION_MISMATCH', 'CONFIGURATION_OUTCOME_UNKNOWN',
  'SESSION_LOCKED', 'ABORTED', 'TIMEOUT', 'EXECUTION_TIMEOUT',
  'AGENT_SPAWN_ENOENT', 'AGENT_STARTUP_FAILED', 'AGENT_DISCONNECTED', 'AUTH_REQUIRED',
  'SESSION_MODEL_REPLAY_FAILED', 'SESSION_CONFIG_OPTION_REPLAY_FAILED', 'SESSION_JOURNAL_WRITE_FAILED',
  'RUNTIME', 'USAGE', 'ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EIO',
]);
export const CONFIGURATION_PHASES = Object.freeze(['initialization', 'resume', 'configure_model', 'configure_effort', 'persist', 'verify', 'unknown']);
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
export function publicError(error) {
  const code = uncertainQueueCode(error) ? 'SESSION_OUTCOME_UNKNOWN' : ERROR_CODES.has(error?.code) ? error.code : 'EXECUTION_FAILED';
  const details = ['CONFIGURATION_FAILED', 'CONFIGURATION_OUTCOME_UNKNOWN'].includes(error?.code) ? publicConfigurationFailureDetails(error.details) : undefined;
  return { code, message: `Execution did not complete (${code}); private backend error details were not persisted.`, ...(details ? { details } : {}) };
}
