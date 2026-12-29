import { bridgeError } from './grants.mjs?bridge-cdx1';
import { validateActionArgs } from './protocol.mjs?bridge-cdx1';
/** Parent bearer authenticates; exact child grant is resolved only by the registry. */
export function createCreationRouter({ grants, store, adapter, jobs, creationAdapter }) {
  let chain = Promise.resolve();
  const bindings = new Map();
  const remove = grants.onRevoke(parentId => {
    for (const [childId, parent] of bindings) if (parent === parentId) { bindings.delete(childId); void adapter.retireGrant(childId).catch(() => {}); }
  });
  const run = async ({ grant, action, args }) => {
    const live = grants.lookup(grant?.grantId);
    if (!live || live.kind !== 'workspace-create' || JSON.stringify(live) !== JSON.stringify(grant)) throw bridgeError('UNAUTHORIZED', 'Inactive creation authorization.');
    validateActionArgs(action, args, { creation: true });
    if (['create', 'createStatus', 'listCreated'].includes(action)) return store.invoke({ grant: live, action, args });
    const child = grants.lookupChild(args.childHandle, live.grantId);
    const record = store.lookupCreation(child.creationId);
    if (!record || record.state !== 'ready' || !record.active || record.sessionId !== child.sessionId || child.clientId !== live.clientId || record.grant.clientId !== live.clientId || record.grant.grantId !== live.grantId) throw bridgeError('GRANT_SCOPE_MISMATCH', 'Created session is not ready.');
    if (action === 'getModel') return creationAdapter.getModel({ grant: live, sessionId: child.sessionId });
    if (action === 'setModel') {
      const current = await jobs.readSession({ currentGrant: child, sessionId: child.sessionId });
      if (current.jobs.some(j => ['accepted', 'running', 'unknown'].includes(j.state))) throw bridgeError('SESSION_BUSY', 'Wait for confirmed job completion before changing model.');
      return creationAdapter.setModel({ grant: live, sessionId: child.sessionId, model: args.model });
    }
    adapter.bindCreated(live.grantId, child.grantId); bindings.set(child.grantId, live.grantId);
    if (action === 'send') {
      const page = await store.invoke({ grant: live, action: 'listCreated', args: { limit: 100 } });
      let busy = 0, replay = false;
      for (const item of page.items) {
        if (!item.childHandle) continue;
        const member = grants.lookupChild(item.childHandle, live.grantId);
        const records = await jobs.readSession({ currentGrant: member, sessionId: member.sessionId });
        busy += records.jobs.filter(j => ['accepted', 'running', 'unknown'].includes(j.state)).length;
        replay ||= member.grantId === child.grantId && records.jobs.some(j => j.requestId === args.requestId);
      }
      if (!replay && busy >= live.maxConcurrent) throw bridgeError('SESSION_BUSY', 'Creation authorization concurrency limit reached.');
    }
    const { childHandle, ...jobArgs } = args;
    return jobs.invoke({ grant: child, action, args: jobArgs });
  };
  return { invoke(request) { const result = chain.then(() => run(request)); chain = result.catch(() => {}); return result; }, async close() { remove(); await chain; await Promise.allSettled([...bindings.keys()].map(id => adapter.retireGrant(id))); bindings.clear(); } };
}
