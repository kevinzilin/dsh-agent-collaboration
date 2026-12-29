// Sanitized structural fixture from the 2026-12-11 completed-turn failure.
// Contains no original credentials, prompts, context, title request or reasoning.
export function completedReplyFrames({ requestId, grantId, clientId = 'antigravity' }) {
  const ev = (seq, type, data, surface = false) => ({ type: 'event', event: { seq, time: 1000 + seq, type, data, ...(surface ? { surfaceOp: 'append' } : {}) } });
  const input = { id: 'fixture-message', role: 'user', source: { kind: 'user', rpcId: requestId, principal: { kind: 'collab-bridge', grantId, clientId } }, content: [{ type: 'text', text: 'connection test' }] };
  const context = (seq, kind) => ev(seq, 'user/message', { id: `context-${seq}`, role: 'user', source: { kind }, content: [{ type: 'text', text: 'PRIVATE_CONTEXT' }] }, true);
  return [
    ev(0, 'sandbox/mode', { mode: 'workspace-write' }),
    ev(1, 'approval/policy', { policy: 'ask' }),
    ev(2, 'permission/preset', { preset: 'PRIVATE_PRESET' }),
    ev(3, 'model/selection', { model: 'PRIVATE_MODEL' }),
    ev(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [input] }),
    ev(5, 'turn/start', { turn: 1 }),
    ev(6, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev(7, 'step/start', { turn: 1, step: 1 }),
    ev(8, 'system/message', { turn: 1, step: 1, message: { content: 'PRIVATE_SYSTEM' } }, true),
    ev(9, 'user/message', input, true),
    context(10, 'agent-instructions'), context(11, 'runtime-context'), context(12, 'time-context'),
    ev(13, 'request/header', { private: 'PRIVATE_HEADER' }),
    ev(14, 'request/context', { private: 'PRIVATE_REQUEST' }),
    ev(15, 'session/title', { title: 'PRIVATE_TITLE' }),
    ev(16, 'session/title-llm-request', { system: 'PRIVATE_TITLE_SYSTEM', messages: 'PRIVATE_TITLE_INPUT' }),
    ev(17, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '你好，DSH 已收到 Antigravity 的连通性测试消息。' }, { type: 'reasoning', text: 'PRIVATE_REASONING' }] }, stream: [{ type: 'reasoning-chunks', texts: ['PRIVATE_STREAM'] }] }, true),
    ev(18, 'step/end', { turn: 1, step: 1 }), ev(19, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}
