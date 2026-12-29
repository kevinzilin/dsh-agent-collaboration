function validStats(stats) {
  if (!stats) return false;
  const { requested, approved, denied, cancelled } = stats;
  return [requested, approved, denied, cancelled].every(v => Number.isSafeInteger(v) && v >= 0) &&
    requested === approved + denied + cancelled;
}
export function permissionFailure(stats) {
  if (!validStats(stats)) return;
  if (stats.denied) return 'PERMISSION_DENIED';
  if (stats.cancelled) return 'PERMISSION_CANCELLED';
}

const MAX_FRAMES = 8192;
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 256);

function permissionOptions(params) {
  if (typeof params?.toolCall?.toolCallId !== 'string' || !params.toolCall.toolCallId ||
      !Array.isArray(params.options) || params.options.length > 128) return;
  const options = new Map();
  for (const option of params.options) {
    const {optionId,kind} = option ?? {};
    if (typeof optionId !== 'string' || !validId(optionId) || options.has(optionId) ||
        !['allow_once','allow_always','reject_once','reject_always'].includes(kind)) return;
    options.set(optionId, kind);
  }
  return options;
}
function permissionDecision(options, result) {
  const choice = result?.outcome;
  if (choice?.outcome === 'cancelled' && !Object.hasOwn(choice, 'optionId')) return 'cancelled';
  if (choice?.outcome !== 'selected' || !options.has(choice.optionId)) return;
  const kind = options.get(choice.optionId);
  return kind === 'reject_once' || kind === 'reject_always' ? 'denied' : 'approved';
}

// The owned client sees both directions. Its aggregate delta ALSO includes
// unrelated sessions and requests during setup/drain. Corroborate scoped RPC
// pairs with that delta, never use the client counters alone as attribution.
export function ownedPromptWindow(sessionId) {
  const stats = { requested:0, approved:0, denied:0, cancelled:0 };
  const incoming = new Set(), pending = new Map();
  let promptId, stopReason, active = false, complete = false, ambiguous = false;
  return {
    written() { if (promptId !== undefined && !complete) active = true; },
    observe(message, direction) {
      if (message?.jsonrpc !== '2.0' || complete) return false;
      const {id,method,params,result} = message;
      const response = Object.hasOwn(message,'result') || Object.hasOwn(message,'error');
      if (direction === 'outbound') {
        if (method === 'session/prompt') {
          if (promptId !== undefined || response || !validId(id) || params?.sessionId !== sessionId) {
            complete = ambiguous = true;
          } else promptId = id;
        } else if (active && pending.has(id) && response) {
          const verdict = permissionDecision(pending.get(id), result);
          if (!verdict || Object.hasOwn(message,'method') || Object.hasOwn(message,'error')) ambiguous = true;
          else { stats[verdict]++; stats.requested++; }
          pending.delete(id);
        }
        return false;
      }
      if (direction !== 'inbound') return false;
      if (promptId !== undefined && id === promptId && response) {
        if (!active || Object.hasOwn(message,'method') || Object.hasOwn(message,'error') || !['end_turn','cancelled'].includes(result?.stopReason)) ambiguous = true;
        else stopReason = result.stopReason;
        complete = true;
        return false;
      }
      if (Object.hasOwn(message,'id') && typeof method === 'string') {
        if (!validId(id) || incoming.size >= MAX_FRAMES || incoming.has(id)) ambiguous = true;
        if (ambiguous) return false;
        incoming.add(id);
        if (active && method === 'session/request_permission' && params?.sessionId === sessionId) {
          const options = permissionOptions(params);
          if (response || !options || pending.size >= 128) ambiguous = true;
          else pending.set(id,options);
        }
        return false;
      }
      return active && !response && !Object.hasOwn(message,'id') && method === 'session/update' && params?.sessionId === sessionId;
    },
    confirmed(reason) { return complete && !ambiguous && !pending.size && stopReason === reason; },
    scopedStats(total, reason = 'end_turn') {
      if (!this.confirmed(reason) || !validStats(total)) return;
      if (Object.keys(stats).every(key=>stats[key] <= total[key])) return stats;
    },
  };
}
