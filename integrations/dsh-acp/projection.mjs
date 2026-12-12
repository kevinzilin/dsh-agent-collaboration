// Raw ACP thoughts/tool bodies never reach a public sink or ledger.
import { createStreamRedactor, redactText } from '../collab-core/stream-redaction.mjs';
const textEvent = text => ({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text });
const isText = update => update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string';
const id = value => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value);
const statuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other']);
export function projectUpdate(update, hiddenTools = new Set()) {
  if (!update || typeof update !== 'object') return null;
  if (isText(update)) return textEvent(redactText(update.content.text).slice(0, 1024 * 1024));
  if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate) || !id(update.toolCallId)) return null;
  if (update.kind === 'think') hiddenTools.add(update.toolCallId);
  if (hiddenTools.has(update.toolCallId)) return null;
  return { type: update.sessionUpdate, toolCallId: update.toolCallId, ...(statuses.has(update.status) ? { status: update.status } : {}), ...(kinds.has(update.kind) ? { kind: update.kind } : {}) };
}
export function createPublicCollector(onEvent) {
  const hiddenTools = new Set(), toolEvents = [], redactor = createStreamRedactor();
  let text = '', tail = Promise.resolve(), gap = false, count = 0, closed = false;
  function emit(event) {
    if (!event || event.text === '') return;
    if (++count > 20000 || text.length + (event.text?.length ?? 0) > 4 * 1024 * 1024) { gap = true; return; }
    if (event.type === 'text_delta') text += event.text;
    else toolEvents.push(event);
    if (onEvent) tail = tail.then(async () => {
      if (gap) return;
      let timer;
      try { await Promise.race([Promise.resolve().then(() => onEvent(event)), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('sink timeout')), 5000); })]); }
      finally { clearTimeout(timer); }
    }).catch(() => { gap = true; });
  }
  return {
    update(raw) {
      if (closed) return;
      // Process untruncated public chunks as a single stream, including across
      // intervening tool activity. Never give the raw fragment to a sink.
      if (isText(raw)) emit(textEvent(redactor.push(raw.content.text)));
      else emit(projectUpdate(raw, hiddenTools));
    },
    async result({ complete = true } = {}) {
      if (!closed) {
        closed = true;
        if (complete) emit(textEvent(redactor.finish()));
      }
      await tail;
      return { text, answer: text, toolEvents, ...(gap ? { eventGap: { deliveryUncertain: true, code: 'EVENT_DELIVERY_GAP' }, limitations: ['Public updates were bounded or a sink failed.'] } : {}) };
    },
  };
}
