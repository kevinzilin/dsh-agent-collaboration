import { createHash } from 'node:crypto';
import { bridgeError } from './grants.mjs?bridge-cdx1';

/**
 * Existing-Host adapter, NOT a second SDK Host and NOT a complete DSH job system.
 * No listener starts here. Host-only bind/revoke methods must never be exported
 * as agent tools or external HTTP actions. The UI's authenticated RPC Peer is the
 * authority for bind; a client-supplied owner boolean is never accepted here.
 *
 * Verified installed @deepseek-ai packages 0.3.0-rc.1 source references:
 * dsh-client-connection/src/rpc.ts:242-247 createPeer({principal,interactions}).
 * dsh-typert-protocol/src/types.ts:450-477 principal is credential-free JSON.
 * dsh-api-remote-access/src/types.ts:28-66,89-103 role/binding/policy signatures.
 * dsh-api-remote-access/README.md:27-46,87 no owner checks; exact resource grants;
 *   non-owner cannot answer waterfalls. Grant no global/event/approval actions.
 * dsh-api-gateway/src/types.ts:11-28,178-191 invoke/stream named args and peer.
 * dsh-api-gateway/src/index.ts:793-858 checks access before resolving lookups,
 *   creates invocation-bound receiver. Do NOT directly call controller.prompt:
 * dsh-api-session-controller/src/index.ts:467-491 persists non-owner principal
 *   from this.ctx.invocation; direct trusted calls would look owner-authored.
 * dsh-api-session-controller/src/types.ts:324-337 queue/text accepted receipt;
 *   492-498 follow defaults passive; 559-570 follow contains raw event snapshots.
 * dsh-api-session-controller/src/commands.ts:321-387,389-412 prompt dedupe is
 *   requestId only, acceptance is inbox insertion NOT completion.
 * dsh-api-session-controller/README.md:34 raw tool/result fields pass unchanged.
 * dsh-llm/src/assistant-stream.ts:19-44 compact records include private reasoning.
 * Thus consumeInternalFollow is trusted Host-only raw input for a future public
 * projection. Never serialize its frames to HTTP/MCP. status/events/result stay
 * BRIDGE_UNAVAILABLE until a persisted grant/job binding and projection exist.
 * TypeScript users must declare PrincipalMap['collab-bridge']; JS needs no SDK.
 */
export const PRINCIPAL_KIND = 'collab-bridge';
// Only a committed input (not a queued request or an active grant) marks the
// current turn. The Host reconstructs this bit even if loaded mid-turn. Never
// edit a shared preset/tool registry or consult mutable pairing state here.
export async function registerCodexGuard(ctx, stateSchema) {
  const turns = await ctx.sessionProjections.register({
    key: 'desktop-collaboration-bridge/codex-turn', stateSchema, stateVersion: 1,
    init: () => false,
    apply(marked, event) {
      if (event.type === 'turn/start' || event.type === 'turn/end') return false;
      if (event.type !== 'user/message') return marked;
      const principal = event.data.source?.principal;
      return marked || (principal?.kind === PRINCIPAL_KIND && principal.clientId === 'codex');
    },
  });
  // Both registrations belong to this plugin's Cordis fiber. A global guard
  // sees existing Agents too; check the executing Agent's own session only.
  ctx.tools.guard(exec => {
    if (exec.name !== 'subagent_codex' && !(exec.arguments?.backend === 'codex' &&
      ['external_session', 'external_subagent_send'].includes(exec.name))) return;
    if (exec.agent?.session && turns.stateOf(exec.agent.session)) return 'A Codex desktop request cannot delegate back to Codex during this turn.';
  });
}
const ROLE = Object.freeze({ name: 'collab-bound-session', resource: 'session', actions: Object.freeze(['session/prompt', 'session/follow']) });
const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const deny = reason => ({ kind: 'deny', reason });
const allow = () => ({ kind: 'allow' });
const unavailable = () => bridgeError('BRIDGE_UNAVAILABLE', 'Persisted DSH job binding and public projection are not available.');

/** grants is createGrantRegistry's Host-owned object; never accept it from wire. */
export function createDesktopAdapter({ ctx, grants, clock = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!ctx?.connection?.createPeer || !ctx?.typertGateway?.invoke || !ctx?.typertGateway?.stream || !ctx?.remoteAccess?.registerPolicy || !grants?.lookup) throw unavailable();
  const bound = new Map(), revoked = new Set(); let disposed = false;
  function liveGrant(grantId) {
    if (disposed || revoked.has(grantId)) return undefined;
    // Trusted Host-only lookup returns scope, never a bearer or fabricated owner.
    const grant = grants.lookup(grantId);
    return grant && grant.expiresAt > clock() ? grant : undefined;
  }
  function sameGrant(a, b) {
    return a && b && ['grantId', 'hostInstanceId', 'sessionId', 'clientId', 'expiresAt'].every(key => a[key] === b[key]) && JSON.stringify(a.actions) === JSON.stringify(b.actions);
  }
  function active(grantId) {
    const state = bound.get(grantId), grant = liveGrant(grantId);
    return state && !state.controller.signal.aborted && sameGrant(state.grant, grant) ? state : undefined;
  }
  function requireOwner(peer) {
    if (!peer || peer.principal?.kind !== 'owner' || peer.signal?.aborted) throw bridgeError('OWNER_REQUIRED', 'Authenticated owner Peer required.');
  }
  function scope(grant) {
    const state = active(grant?.grantId);
    if (!state || !sameGrant(state.grant, grant)) throw bridgeError('GRANT_SCOPE_MISMATCH', 'Grant is not bound to this Host session.');
    return state;
  }
  function checkPolicy(state, { action, args }) {
    if (!active(state.grant.grantId)) return deny('grant-expired-or-revoked');
    if (args === undefined) return allow(); // Access snapshot only; concrete calls are checked below.
    if (!exact(args, ['request']) || !object(args.request)) return deny('invalid-bridge-request');
    const r = args.request;
    if (action === 'session/prompt') {
      if (!state.grant.actions.includes('send') || !exact(r, ['requestId', 'sessionId', 'mode', 'content']) || r.sessionId !== state.grant.sessionId || r.mode !== 'queue' || !Array.isArray(r.content) || r.content.length !== 1 || !exact(r.content[0], ['type', 'text']) || r.content[0].type !== 'text' || typeof r.content[0].text !== 'string' || !r.content[0].text.trim() || r.content[0].text.length > 200000 || r.content[0].text.includes('\0') || state.admittedRequests.get(r.requestId) !== hash(r.content[0].text)) return deny('queue-text-only');
    } else if (action === 'session/follow') {
      if (!state.grant.actions.includes('events') || !exact(r, ['address', 'maxMessages']) || !exact(r.address, ['kind', 'sessionId']) || r.address.kind !== 'session' || r.address.sessionId !== state.grant.sessionId || r.maxMessages !== 50) return deny('passive-bound-follow-only');
    } else return deny('unsupported-bridge-action');
    return allow();
  }
  const removePolicy = ctx.remoteAccess.registerPolicy(PRINCIPAL_KIND, {
    bindings(principal) {
      const state = principal?.kind === PRINCIPAL_KIND ? active(principal.grantId) : undefined;
      if (!state || principal.clientId !== state.grant.clientId || principal.hostInstanceId !== state.grant.hostInstanceId) return [];
      const actions = ROLE.actions.filter(action => state.grant.actions.includes(action === 'session/prompt' ? 'send' : 'events'));
      return [{ role: { ...ROLE, actions }, resource: { kind: 'session', id: state.grant.sessionId }, condition: request => checkPolicy(state, request) }];
    },
  });
  async function retire(grantId) {
    const state = bound.get(grantId); revoked.add(grantId);
    if (!state) return;
    bound.delete(grantId); clearTimer(state.timer); state.controller.abort(bridgeError('UNAUTHORIZED', 'Pairing ended.'));
    ctx.remoteAccess.invalidate(state.peer.principal);
    await state.peer.dispose();
  }
  function bindVerified(grantId) {
      const grant = liveGrant(grantId);
      if (!grant) throw bridgeError('UNAUTHORIZED', 'No active owner-issued grant.');
      const existing = active(grantId);
      if (existing) return { bound: true, grantId, sessionId: grant.sessionId };
      const principal = Object.freeze({ kind: PRINCIPAL_KIND, grantId, clientId: grant.clientId, hostInstanceId: grant.hostInstanceId });
      const peer = ctx.connection.createPeer({ principal, interactions: 'none' });
      const state = { grant, peer, controller: new AbortController(), admittedRequests: new Map(), timer: null };
      bound.set(grantId, state);
      state.timer = setTimer(() => { void retire(grantId).catch(() => {}); }, Math.max(1, grant.expiresAt - clock()));
      state.timer?.unref?.(); ctx.remoteAccess.invalidate(principal);
      return { bound: true, grantId, sessionId: grant.sessionId };
  }
  return {
    /** Only call from a Host RPC handler after it validates the actual carrier Peer. */
    bind(ownerPeer, grantId) { requireOwner(ownerPeer); return bindVerified(grantId); },
    /** Host-only derivation, never a wire action. Registry owns the verified creation. */
    bindCreated(parentId, childHandle) {
      const parent = grants.lookup(parentId), child = grants.lookupChild?.(childHandle, parentId);
      if (parent?.kind !== 'workspace-create' || child?.kind !== 'created-session' || child.parentGrantId !== parent.grantId || child.hostInstanceId !== parent.hostInstanceId || child.clientId !== parent.clientId) throw bridgeError('GRANT_SCOPE_MISMATCH', 'No verified child creation grant.');
      return bindVerified(child.grantId);
    },
    /** The only external adapter method. No raw follow or generic Gateway dispatch. */
    async invoke({ grant, action, args, signal }) {
      const state = scope(grant);
      if (action !== 'send') throw unavailable();
      if (!state.grant.actions.includes('send')) throw bridgeError('UNAUTHORIZED', 'Send capability is not granted.');
      if (!exact(args, ['requestId', 'prompt']) || typeof args.requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(args.requestId) || typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 200000 || args.prompt.includes('\0')) throw bridgeError('INVALID_BODY', 'Stable requestId and non-empty bounded text required.');
      const requestId = `collab-${hash(`${grant.grantId}:${args.requestId}`)}`;
      const digest = hash(args.prompt), previous = state.admittedRequests.get(requestId);
      if (previous !== undefined && previous !== digest) throw bridgeError('REQUEST_CONFLICT', 'requestId is already associated with another prompt.');
      // Retain identities on ambiguous errors: retry same request, never generate another id.
      if (previous === undefined && state.admittedRequests.size >= 1000) throw bridgeError('SESSION_BUSY', 'Pairing request ledger is full.');
      state.admittedRequests.set(requestId, digest);
      const combined = signal ? AbortSignal.any([signal, state.controller.signal, state.peer.signal]) : AbortSignal.any([state.controller.signal, state.peer.signal]);
      combined.throwIfAborted();
      const result = await ctx.typertGateway.invoke({ namespace: 'session', method: 'prompt', args: { request: { requestId, sessionId: state.grant.sessionId, mode: 'queue', content: [{ type: 'text', text: args.prompt }] } }, peer: state.peer, signal: combined });
      if (result?.accepted !== true) throw bridgeError('BRIDGE_FAILED', 'Prompt acceptance was not confirmed.');
      return { accepted: true, requestId: args.requestId }; // Never claim task completion or fabricate jobId.
    },
    /** Trusted internal raw-consumer hook ONLY; not an HTTP handler or public event API. */
    async consumeInternalFollow(grantId, onRawFrame, { signal } = {}) {
      const state = active(grantId);
      if (!state || !state.grant.actions.includes('events') || typeof onRawFrame !== 'function') throw bridgeError('GRANT_SCOPE_MISMATCH', 'Internal follow is not bound.');
      const combined = signal ? AbortSignal.any([signal, state.controller.signal, state.peer.signal]) : AbortSignal.any([state.controller.signal, state.peer.signal]);
      combined.throwIfAborted();
      const stream = await ctx.typertGateway.stream({ namespace: 'session', method: 'follow', args: { request: { address: { kind: 'session', sessionId: state.grant.sessionId }, maxMessages: 50 } }, peer: state.peer, signal: combined });
      for await (const frame of stream) { combined.throwIfAborted(); if (!active(grantId)) throw bridgeError('UNAUTHORIZED', 'Pairing ended.'); await onRawFrame(frame); }
    },
    /**
     * Host-internal cleanup after failed issue/owner disconnect. This only removes
     * authority; it does NOT mutate the registry. Caller revokes registry first.
     * No owner liveness needed; never expose as an RPC endpoint or agent tool.
     */
    async retireGrant(grantId) { await retire(grantId); },
    /** Host-only: revoke registry grant and stop every active call/stream for its Peer. */
    async revoke(ownerPeer, grantId) { requireOwner(ownerPeer); const result = grants.revoke({ owner: true }, grantId); await retire(grantId); return result; },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await Promise.allSettled([...bound.keys()].map(retire));
      removePolicy();
    },
  };
}
