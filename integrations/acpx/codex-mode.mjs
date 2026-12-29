// codex-acp parses the first trimmed text block as a local command before
// applying turn permissions. Delegations carry task text, never host controls.
export function codexTaskText(text) {
  return text.trimStart().startsWith('/') ? 'Delegated task (literal text):\n' + text : text;
}

// ACP approvals govern permission requests, not the Codex command sandbox.
// Bind this turn on the very connection that will carry session/prompt.
export async function confirmCodexMode({ permissions, setMode, signal }) {
  const mode = permissions === 'approve-writes' ? 'workspace-write'
    : permissions === 'approve-all' ? 'agent-full-access' : 'read-only';
  signal?.throwIfAborted();
  try {
    const response = await setMode(mode);
    signal?.throwIfAborted();
    const modes = response?.configOptions?.filter(option => option.id === 'mode');
    if (modes?.length === 1 && modes[0].currentValue === mode) return response;
  } catch {
    signal?.throwIfAborted();
  }
  throw Object.assign(new Error('Codex did not confirm the required sandbox mode. No prompt was sent.'),
    { code: 'CODEX_MODE_UNCONFIRMED' });
}
