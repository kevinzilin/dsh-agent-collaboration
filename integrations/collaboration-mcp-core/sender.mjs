import { publicSelection } from '../collab-core/projection.mjs';

function codexTurn(meta) {
  const turn = meta?.['x-codex-turn-metadata'];
  if (typeof turn !== 'string') return turn;
  try { return JSON.parse(turn); } catch { return undefined; }
}

// Private monitor scope only. Never add host identifiers to the public selection.
export function codexThread(meta) {
  return meta?.threadId ?? codexTurn(meta)?.thread_id;
}

export function codexSender(meta) {
  const turn = codexTurn(meta);
  return publicSelection({ model: turn?.model, reasoningEffort: turn?.reasoning_effort });
}

export const senderInstructions = 'On every delegation, including follow-ups, provide your own current sender_model and sender_reasoning_effort when known. Host-reported values take priority. Omit unknown fields without delaying the task. Never infer them from the target, defaults or previous turns.';
export const senderFields = {
  sender_model: { type: 'string', minLength: 1, maxLength: 256, description: 'Send your own model ID for this turn to the public monitor whenever known. Omit if unknown. Never include credentials.' },
  sender_reasoning_effort: { type: 'string', minLength: 1, maxLength: 256, description: 'Send your own reasoning effort or thought level for this turn whenever known. Omit if unknown. Never include reasoning text.' },
};
export function senderObservation(args, sender, hostSessionId) {
  for (const key of Object.keys(senderFields)) {
    const value = args[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)))
      throw Object.assign(new Error('Invalid sender selection.'), { code: 'INVALID_INPUT' });
  }
  const declared = publicSelection({
    model: sender?.model ? undefined : args.sender_model,
    reasoningEffort: sender?.reasoningEffort ? undefined : args.sender_reasoning_effort,
  });
  return { ...(hostSessionId && { hostSessionId }), ...(sender && { sender }), ...(declared && { declared }) };
}
