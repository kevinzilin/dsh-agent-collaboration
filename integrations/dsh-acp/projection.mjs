// Raw ACP thoughts/tool bodies never reach a public sink or ledger.
import { createStreamRedactor, redactText } from '../collab-core/stream-redaction.mjs';
import { WINDOWS_GRANT_WARNING } from '../collab-core/observation-details.mjs';
import { privateOrigin } from '../acpx/public-update.mjs';
const ANSWER_LIMIT = 4 * 1024 * 1024;
const WINDOWS_SHELL = { title: 'pwsh', kind: 'other' };
const GRANT_DENIED = 'Error: sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(';
const NOT_LAUNCHED = '). The command did not run;';
const textEvent = text => ({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text });
// Filter before both standalone projection and the unbounded answer check.
const isText = update => update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
  typeof update.content.text === 'string' && !privateOrigin(update);
const id = value => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value);
const statuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other']);
export function projectUpdate(update, hiddenTools = new Set()) {
  if (!update || typeof update !== 'object') return null;
  if (isText(update)) return textEvent(redactText(update.content.text).slice(0, 1024 * 1024));
  if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate) || !id(update.toolCallId)) return null;
  if (privateOrigin(update)) hiddenTools.add(update.toolCallId);
  if (hiddenTools.has(update.toolCallId)) return null;
  return { type: update.sessionUpdate, toolCallId: update.toolCallId, ...(statuses.has(update.status) ? { status: update.status } : {}), ...(kinds.has(update.kind) ? { kind: update.kind } : {}) };
}
function deniedBeforeLaunch(event, update, commands, cwd) {
  if (event?.type === 'tool_call') {
    if (update.title === WINDOWS_SHELL.title && event.kind === WINDOWS_SHELL.kind && event.status === 'in_progress' && commands.size < 1024) commands.add(event.toolCallId);
    else commands.delete(event.toolCallId);
    return false;
  }
  if (event?.type !== 'tool_call_update' || !['failed', 'completed', 'cancelled'].includes(event.status)) return false;
  if (!commands.delete(event.toolCallId) || event.status !== 'failed') return false;
  if (typeof cwd !== 'string' || !/^[A-Za-z]:\\/.test(cwd) || !Array.isArray(update.content) || update.content.length !== 1) return false;
  const entry = update.content[0], block = entry?.content;
  if (entry?.type !== 'content' || block?.type !== 'text' || typeof block.text !== 'string') return false;
  const prefix = GRANT_DENIED + cwd + NOT_LAUNCHED;
  return block.text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase();
}

export function createPublicCollector(onEvent, cwd) {
  const hiddenTools = new Set(), commands = new Set(), toolEvents = [], redactor = createStreamRedactor();
  let text = '', truncated = false, tail = Promise.resolve(), gap = false, count = 0, closed = false;
  let answered = false, toolFailed = false, launchDenied = false, permissionFailure;
  // The saved answer is independent of the event budget and sink failures.
  // After the first overflow retain a continuous prefix, never a later suffix.
  function append(delta) {
    if (!delta || truncated) return;
    const room = ANSWER_LIMIT - text.length;
    if (delta.length > room) {
      text = (text + delta.slice(0, room)).replace(/[\uD800-\uDBFF]$/, '');
      truncated = gap = true;
      return;
    }
    text += delta;
    emit(textEvent(delta));
  }
  function emit(event) {
    if (!event) return;
    if (++count > 20000) { gap = true; return; }
    if (event.type !== 'text_delta') toolEvents.push(event);
    if (onEvent) tail = tail.then(async () => {
      if (gap) return;
      let timer;
      try { await Promise.race([Promise.resolve().then(() => onEvent(event)), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('sink timeout')), 5000); })]); }
      finally { clearTimeout(timer); }
    }).catch(() => { gap = true; });
  }
  return {
    permission(code) {
      if (closed) return;
      if (code === 'PERMISSION_DENIED' || (code === 'PERMISSION_CANCELLED' && !permissionFailure)) permissionFailure = code;
    },
    update(raw) {
      if (closed) return;
      // Process untruncated public chunks as a single stream, including across
      // intervening tool activity. Never give the raw fragment to a sink.
      if (isText(raw)) {
        // Evidence must cover the entire stream, not the bounded sink output.
        answered ||= raw.content.text.trim().length > 0;
        append(redactor.push(raw.content.text));
      } else {
        const event = projectUpdate(raw, hiddenTools);
        if (deniedBeforeLaunch(event, raw, commands, cwd)) launchDenied = true;
        toolFailed ||= event?.status === 'failed';
        emit(event);
      }
    },
    async result({ complete = true } = {}) {
      if (!closed) {
        closed = true;
        if (complete) append(redactor.finish());
      }
      await tail;
      const taskFailure = complete && !answered && (permissionFailure ?? (launchDenied ? 'WINDOWS_WORKSPACE_GRANT_DENIED' : toolFailed ? 'TOOL_FAILED_NO_ANSWER' : 'EMPTY_RESPONSE'));
      return { text, answer: text, toolEvents, ...(truncated && { truncated }), ...(taskFailure ? { taskFailure } : {}),
        ...(launchDenied && { warnings: [WINDOWS_GRANT_WARNING] }),
        ...(gap ? { eventGap: { deliveryUncertain: true, code: 'EVENT_DELIVERY_GAP' }, limitations: ['Public updates were bounded or a sink failed.'] } : {}) };
    },
  };
}
