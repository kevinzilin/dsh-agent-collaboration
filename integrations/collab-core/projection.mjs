// Public projection is deny-by-default; it is not a general-purpose DLP system.
const TEXT_LIMIT = 1024 * 1024;
const safeId = value => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value) ? value : undefined;
const statuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
const toolKinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
export function publicText(value) {
  if (typeof value !== 'string') return undefined;
  // Defense in depth for common credential formats; arbitrary secrets in public
  // natural language cannot be identified reliably. Never accept raw/env/auth blobs.
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat)[-_][A-Za-z0-9_-]{12,}\b/g, '[REDACTED TOKEN]')
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|authorization)\b\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1=[REDACTED]');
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
export function projectResult(value) {
  const answer = publicText(value?.text ?? value?.answer);
  const limitations = ['Tool activity is a schema-limited observation, not a complete audit or independent verification.', 'Public-text filtering is not comprehensive secret detection.'];
  const truncated = value?.truncated === true || (answer?.length ?? 0) > 16 * TEXT_LIMIT;
  if (truncated) limitations.push('Final answer was truncated at the producer or storage limit.');
  if (Array.isArray(value?.limitations)) limitations.push(...value.limitations.filter(v => typeof v === 'string').slice(0, 20).map(v => publicText(v).slice(0, 4000)));
  // Warnings are public adapter text; all arbitrary metadata, trace and errors are dropped.
  const warnings = Array.isArray(value?.warnings) ? value.warnings.filter(v => typeof v === 'string').slice(0, 20).map(v => publicText(v).slice(0, 4000)) : [];
  for (const key of ['traceWarning', 'eventWarning']) if (typeof value?.[key] === 'string') warnings.push(publicText(value[key]).slice(0, 4000));
  const gap = value?.eventGap?.deliveryUncertain === true ? {
    code: ['SINK_TIMEOUT', 'SINK_ERROR', 'SINK_OVERFLOW', 'EVENT_SINK_TIMEOUT', 'EVENT_SINK_FAILED', 'EVENT_SINK_OVERFLOW', 'EVENT_SINK_DRAIN_LIMIT'].includes(value.eventGap.code) ? value.eventGap.code : 'EVENT_DELIVERY_GAP',
    droppedEvents: Number.isSafeInteger(value.eventGap.droppedEvents) && value.eventGap.droppedEvents >= 0 ? value.eventGap.droppedEvents : null,
    deliveryUncertain: true,
  } : undefined;
  return { answer: answer?.slice(0, 16 * TEXT_LIMIT) ?? '', limitations, ...(truncated ? { truncated: true } : {}), ...(warnings.length ? { warnings } : {}), ...(gap ? { eventGap: gap } : {}) };
}
export const ERROR_CODES = new Set(['MODEL_AT_CAPACITY', 'AUTHENTICATION_FAILED', 'SESSION_ROLLOUT_MISSING', 'SESSION_MISMATCH', 'CONFIGURATION_MISMATCH', 'TIMEOUT', 'ABORTED', 'EXECUTION_TIMEOUT', 'SESSION_OUTCOME_UNKNOWN', 'CONFIGURATION_OUTCOME_UNKNOWN', 'CLEANUP_FAILED', 'CLEANUP_TIMEOUT', 'TURN_FAILED', 'TURN_INCOMPLETE', 'OUTPUT_LIMIT', 'ACPX_COMMAND_FAILED', 'DSH_ACP_CONFIG_REQUIRED', 'DSH_ACP_CONFIG_INVALID', 'DSH_ACP_POLICY_DENIED', 'DSH_ACP_POLICY_CHANGED', 'DSH_ACP_SESSION_BUSY', 'DSH_ACP_SESSION_RETIRED', 'DSH_ACP_OUTCOME_UNKNOWN', 'DSH_ACP_CONFIG_UNAVAILABLE', 'DSH_ACP_CONFIGURATION_MISMATCH', 'DSH_ACP_REQUEST_CONFLICT', 'DSH_ACP_LAUNCH_FAILED', 'DSH_ACP_CAPABILITY_MISSING', 'DSH_ACP_RPC_ERROR', 'DSH_ACP_PROTOCOL_ERROR', 'DSH_ACP_TURN_INCOMPLETE', 'DSH_ACP_CONTROL_UNKNOWN', 'DSH_ACP_DISCONNECTED', 'DSH_ACP_CLEANUP_UNKNOWN']);
export function publicError(error) {
  const code = ERROR_CODES.has(error?.code) ? error.code : 'EXECUTION_FAILED';
  return { code, message: `Execution did not complete (${code}); private backend error details were not persisted.` };
}
