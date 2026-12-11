// Raw ACP thoughts/tool bodies never reach a public sink or ledger.
import { publicText } from '../collab-core/projection.mjs';
const id = value => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value);
const statuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other']);
export function projectUpdate(update, hiddenTools = new Set()) {
  if (!update || typeof update !== 'object') return null;
  if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
    return { type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: publicText(update.content.text).slice(0, 1024 * 1024) };
  }
  if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate) || !id(update.toolCallId)) return null;
  if (update.kind === 'think') hiddenTools.add(update.toolCallId);
  if (hiddenTools.has(update.toolCallId)) return null;
  return { type: update.sessionUpdate, toolCallId: update.toolCallId, ...(statuses.has(update.status) ? { status: update.status } : {}), ...(kinds.has(update.kind) ? { kind: update.kind } : {}) };
}
export function createPublicCollector(onEvent) {
  const hiddenTools = new Set(), toolEvents = [];
  let text = '', tail = Promise.resolve(), gap = false, count = 0;
  return {
    update(raw) {
      const event = projectUpdate(raw, hiddenTools); if (!event) return;
      if (++count > 20000 || text.length + (event.text?.length ?? 0) > 4 * 1024 * 1024) { gap = true; return; }
      if (event.type === 'text_delta') text += event.text;
      else toolEvents.push(event);
      if (onEvent) tail = tail.then(async () => {
        if (gap) return;
        let timer;
        try { await Promise.race([Promise.resolve().then(() => onEvent(event)), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('sink timeout')), 5000); })]); }
        finally { clearTimeout(timer); }
      }).catch(() => { gap = true; });
    },
    async result() { await tail; return { text, answer: text, toolEvents, ...(gap ? { eventGap: { deliveryUncertain: true, code: 'EVENT_DELIVERY_GAP' }, limitations: ['Public updates were bounded or a sink failed.'] } : {}) }; },
  };
}
