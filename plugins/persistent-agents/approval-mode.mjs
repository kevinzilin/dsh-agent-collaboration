export function validateApprovalMode(permissions) {
  if (permissions !== undefined && !['approve-reads','approve-writes','deny-all','approve-all'].includes(permissions))
    throw Object.assign(new Error('Unsupported ACP approval mode'), {code:'PROJECT_ACCESS_UNSUPPORTED'});
}

// Only structured kinds grant authority; never infer it from a tool title.
export function decidePermission(mode, params) {
  const tool = params?.toolCall;
  const kinds = [tool?.kind, params?.permission?.kind, params?.permissionKind, params?.kind].filter(k => k !== undefined);
  const kind = kinds[0] ?? 'unknown';
  const denied = { outcome: { outcome: 'cancelled' }, decision: 'denied', kind };
  const read = ['read', 'search'].includes(kind);
  const write = ['edit', 'write'].includes(kind);
  const input = tool?.rawInput;
  const unsafe = params?.requiresElevation || tool?.requiresElevation || input?.sandbox_permissions !== undefined ||
    input?.command !== undefined || input?.cmd !== undefined;
  const allowed = mode === 'approve-all' ? read || write || ['fetch', 'execute', 'delete', 'move', 'switch_mode', 'think'].includes(kind)
    : !unsafe && (mode === 'approve-reads' && read || mode === 'approve-writes' && (read || write));
  if (!allowed || kinds.some(k => k !== kind) || !Array.isArray(params?.options)) return denied;
  const options = params.options.filter(o => typeof o?.optionId === 'string' && o.optionId.trim());
  const choice = options.find(o => o.kind === 'allow_once') ?? (mode === 'approve-all' && options.find(o => o.kind === 'allow_always'));
  if (!choice || options.filter(o => o.optionId === choice.optionId).length !== 1) return denied;
  return { outcome: { outcome: 'selected', optionId: choice.optionId }, decision: 'approved', kind };
}
