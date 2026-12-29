import { observationGap, normalizeJobs, updateJobSelection, pollDelay, isActiveJob, jobCreatedTime } from './runtime.mjs';
import { filterJobs } from './app.mjs';
import { readHistory, mergeEventPage, emptyView, reuseRecords } from './history.mjs';
import { inMonitorProject } from '../collab-core/monitor-project.mjs';

export function columnCapacity(width) { return width >= 930 ? 3 : width >= 720 ? 2 : 1; }

// The channel is a storage identity. Display names, cwd hints and bridge
// placeholders alone must never establish a conversation.
export function sessionKey(job) {
  if (job.channelId && job.sourceBackend && job.backend && job.transport === 'acp') {
    return JSON.stringify([job.sourceBackend,job.backend,job.cwd,job.channelId]);
  }
  return job.jobId;
}

// The catalog is newest first. Filtering by an older ID or fault should
// surface that matching turn while preserving its full session context.
export function sessionHeads(jobs) {
  const seen = new Set();
  return jobs.filter(job => {
    const key = sessionKey(job);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function createBoard(isRead = () => false) {
  const state = {
    jobs: [], slots: [], columns: 0, capacity: 1, focus: '', overview: false, selected: '', project: '',
    query: '', filter: 'all', catalog: null, error: false, pendingHost: '', lastHost: '', retained: '', denied: false,
  };
  const panes = new Map();
  function pane(id) {
    if (!panes.has(id)) panes.set(id, {
      id, mode: 'conversation', paused: false, raw: false, gap: false, job: null,
      priorLimit: 7, past: new Map(), conversation: emptyView(), activity: emptyView(), positions: new Map(),
    });
    return panes.get(id);
  }
  function filtered(query=state.query, filter=state.filter) {
    // Status describes the latest matching turn. Historical faults remain
    // discoverable even after a later successful turn.
    const matches = filterJobs(state.jobs, query);
    if (filter === 'attention' || filter === 'read') {
      const alerts = filterJobs(matches, '', 'attention');
      return sessionHeads(alerts.filter(job => isRead(job) === (filter === 'read')));
    }
    return filter === 'faults'
      ? sessionHeads(filterJobs(matches, '', filter))
      : filterJobs(sessionHeads(matches), '', filter);
  }
  const bySession = new Map();
  function setJobs(jobs) {
    if (jobs === state.jobs) return;
    state.jobs = jobs;
    bySession.clear();
    for (const job of jobs) {
      const key = sessionKey(job);
      if (!bySession.has(key)) bySession.set(key, []);
      bySession.get(key).push(job);
    }
    for (const p of panes.values()) {
      for (const [id, turn] of p.past) if (!jobs.includes(turn.job)) p.past.delete(id);
    }
  }
  const turns = job => bySession.get(sessionKey(job)) ?? [];
  const keyOf = id => sessionKey(state.jobs.find(j => j.jobId === id) || panes.get(id)?.job || {jobId:id});
  function previous(id) {
    const p = panes.get(id);
    if (!p?.job || p.mode !== 'conversation') return [];
    const group = turns(p.job);
    const i = group.findIndex(j => j.jobId === id);
    return i < 0 ? [] : group.slice(i+1, i+1+p.priorLimit).reverse();
  }
  const count = () => Math.min(state.capacity, state.columns || 3);
  const visible = () => {
    if (state.focus) return [state.focus];
    if (state.overview) {
      if (state.retained) return [state.retained];
      const rows = filtered();
      const selectedKey = keyOf(state.selected);
      const job = rows.find(j => j.jobId === state.selected) || rows.find(j => sessionKey(j) === selectedKey) || rows[0];
      return job ? [job.jobId] : [];
    }
    return state.slots.slice(0, count()).map(s => s.selected).filter(Boolean);
  };
  function trim() {
    const keep = new Set([...state.slots.map(s => s.selected), ...visible(), state.selected]);
    for (const id of panes.keys()) if (!keep.has(id)) panes.delete(id);
  }
  function retainOverview() {
    if (!state.overview) return;
    const id = visible()[0], p = panes.get(id);
    if (p && (p.paused || p.reading || p.manual)) state.retained = id;
  }
  function remove(id) {
    state.slots = state.slots.filter(s=>s.selected !== id);
    for (const key of ['focus','selected','retained','pendingHost']) if (state[key] === id) state[key] = '';
    panes.delete(id);
  }
  function revoke(id) {
    if (!id) {
      for (const key of panes.keys()) remove(key);
      setJobs([]);
      state.pendingHost = '';
    } else {
      remove(id);
      setJobs(state.jobs.filter(j => j.jobId !== id));
    }
    state.denied = true;
    state.revocation = (state.revocation ?? 0) + 1;
  }
  function hostSlot(job, original) {
    if (original?.selected === job.jobId && (original.mode === 'fixed' || original.suspended)) return original;
    const intent = updateJobSelection({}, {type:'host', jobId:job.jobId});
    // The displayed job can be outside the latest catalog page.
    return updateJobSelection(intent, {type:'snapshot'}, [job, ...state.jobs]);
  }
  function updateCatalog(snapshot, linkedJob) {
    retainOverview();
    const listed = normalizeJobs(snapshot);
    if (linkedJob) listed.push(linkedJob);
    const partial = snapshot.partial || snapshot.unavailableCount > 0;
    // A partial scan can omit an already loaded turn. Keep the reading
    // window until a complete scan or an explicit denial resolves the gap.
    if (partial) {
      const missing = new Map();
      for (const p of panes.values()) for (const [id, turn] of p.past) missing.set(id, turn.job);
      for (const job of listed) missing.delete(job.jobId);
      if (missing.size) {
        listed.push(...missing.values());
        listed.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
      }
    }
    const jobs = reuseRecords(state.jobs, listed, j => j.jobId);
    setJobs(jobs);
    state.catalog = { partial, hasMore: snapshot.hasMore, count: jobs.length };
    for (const j of jobs) if (panes.has(j.jobId)) {
      const p = pane(j.jobId);
      p.job = j;
      p.gap = observationGap(p.gap,j);
    }
    // A complete authorized directory is authoritative. Evict removed jobs
    // including any cached message windows before the next render.
    if (!state.catalog.partial && !state.catalog.hasMore) {
      const listed = new Set(jobs.map(j=>j.jobId));
      for (const id of panes.keys()) if (!listed.has(id)) remove(id);
      if (!listed.has(state.selected)) state.selected = '';
    }
    const slots = state.slots;
    const heads = sessionHeads(jobs);
    const locked = s => s.mode === 'fixed' || s.suspended || pane(s.selected).paused || state.focus === s.selected;
    // An automatic slot outside the viewport must not reserve a newer job.
    const occupied = new Set(slots.filter((s,i) => i < count() || locked(s)).map(s => keyOf(s.selected)));
    const requested = jobs.find(j => j.jobId === state.pendingHost);
    if (requested && state.overview && !state.focus) {
      state.selected = requested.jobId;
      const outsidePage = linkedJob || !filtered().some(j => j.jobId === requested.jobId);
      state.retained = outsidePage ? requested.jobId : '';
      pane(requested.jobId).job = requested;
      state.pendingHost = '';
    }
    if (requested && !state.overview && !state.focus) {
      const from = slots.findIndex(s => keyOf(s.selected) === sessionKey(requested));
      const free = slots.slice(0,count()).findIndex(s => !locked(s));
      const protectedTurn = from >= 0 && locked(slots[from]) && slots[from].selected !== requested.jobId;
      const to = protectedTurn ? -1 : from >= 0 && from < count() ? from : free >= 0 ? free : slots.length < count() ? slots.length : -1;
      if (to >= 0) {
        if (slots[to]) occupied.delete(keyOf(slots[to].selected));
        const original = slots[from];
        if (from >= 0 && from !== to) slots[from] = slots[to];
        slots[to] = hostSlot(requested, original);
        pane(requested.jobId).job = requested;
        occupied.add(sessionKey(requested));
        state.selected = requested.jobId;
        state.pendingHost = '';
      }
    }
    if (!slots.length && state.pendingHost) return;
    // Fill vacancies first, then replace idle and oldest live slots in place.
    // Leave the other sessions in their columns when a new one arrives.
    const order = [];
    for (let i=0; i<count(); i++) {
      const before = slots[i];
      if (before) before.scopeJob = pane(before.selected).job || before.scopeJob;
      if (before && (locked(before) || state.overview || requested?.jobId === before.selected)) continue;
      // Rank the session by its eligible continuation before admitting newcomers.
      const head = before && turns(before.scopeJob)[0];
      const ranked = head && head.jobId !== before.selected
        ? updateJobSelection(before, {type:'snapshot'}, [head]).scopeJob : before?.scopeJob;
      order.push({i, priority:!before ? 0 : isActiveJob(ranked) ? 2 : 1, time:jobCreatedTime(ranked)});
    }
    order.sort((a,b) => a.priority-b.priority || a.time-b.time);
    for (const {i} of order) {
      const before = slots[i];
      const available = heads.filter(j => !occupied.has(sessionKey(j)) || (before && sessionKey(j) === keyOf(before.selected)));
      const next = updateJobSelection(before, {type:'snapshot'}, available);
      if (!next.selected) continue;
      if (before) occupied.delete(keyOf(before.selected));
      slots[i] = next;
      occupied.add(keyOf(next.selected));
      pane(next.selected).job = next.scopeJob;
    }
    state.slots = slots.filter((s,i) => i < count() || !slots.slice(0,count()).some(v => keyOf(v.selected) === keyOf(s.selected)));
    if (!state.selected) state.selected = state.slots[0]?.selected || '';
    trim();
  }
  function targetSlot(id, index) {
    const job = state.jobs.find(j => j.jobId === id);
    if (!job) return null;
    const current = state.slots.findIndex(s => keyOf(s.selected) === sessionKey(job));
    const explicit = index != null;
    if (index == null && current >= 0 && current < count()) index = current;
    if (index == null) index = state.slots.slice(0,count()).findLastIndex(s => s.mode !== 'fixed' && !s.suspended && !pane(s.selected).paused);
    if (index < 0 && state.slots.length < count()) index = state.slots.length;
    if (index < 0 || index >= count()) return null;
    const prior = state.slots[index];
    if (current !== index && ((prior?.mode === 'fixed' && (!explicit || prior.pinned)) ||
        (current >= 0 && current < count() && state.slots[current].pinned))) return null;
    return {job, current, index, prior};
  }
  function choose(id, slot) {
    const target = targetSlot(id, slot);
    if (!target) return false;
    const {job, current, index, prior} = target;
    if (current === index && state.slots[index].selected !== id) {
      state.slots[index] = { ...updateJobSelection({}, {type:'manual',jobId:id},state.jobs), pinned:state.slots[index].pinned };
    } else if (current !== index) {
      const original = state.slots[current];
      if (current >= 0) state.slots[current] = prior;
      state.slots[index] = original?.pinned ? { ...original, selected:id, scopeJob:job } : updateJobSelection({}, { type:'manual', jobId:id }, state.jobs);
    }
    state.denied = false; state.pendingHost = ''; state.selected = id; pane(id).job = job;
    trim();
    return true;
  }
  function intent(id, type) {
    const i = state.slots.findIndex(s => s.selected === id);
    if (i < 0) return;
    const candidates = sessionHeads(state.jobs).filter(j => !state.slots.some((other,k) => k !== i && (k < count() || other.mode === 'fixed' || other.suspended || pane(other.selected).paused) && keyOf(other.selected) === sessionKey(j)));
    state.slots[i] = updateJobSelection(state.slots[i], {type, paused:pane(id).paused}, candidates);
    if (type === 'fixed' || type === 'auto') state.slots[i].pinned = type === 'fixed';
    if (type === 'auto') {
      const next = state.slots[i];
      pane(next.selected).job = next.scopeJob;
      state.slots = state.slots.filter((s,k) => k === i || keyOf(s.selected) !== keyOf(next.selected));
      if (state.focus === id) state.focus = next.selected;
    }
  }
  function host(id) {
    if (!id || state.lastHost === id) return;
    state.denied = false; state.lastHost = id; state.pendingHost = id;
    if (visible().includes(id)) {
      const i = state.slots.findIndex(s => s.selected === id);
      if (i >= 0) state.slots[i] = hostSlot(state.slots[i].scopeJob, state.slots[i]);
      state.pendingHost = ''; state.selected = id;
    }
  }
  function resetProject(project) {
    panes.clear();
    setJobs([]);
    Object.assign(state,{project, slots:[], focus:'', selected:'', retained:'', pendingHost:'', lastHost:'',
      catalog:null, error:false, denied:false, query:'', filter:'all'});
  }
  return { state, pane, panes, count, visible, filtered, turns, previous, updateCatalog, targetSlot, choose, intent, host, trim, revoke, resetProject };
}

// Conversation and activity have separate windows. On MCP there is one event
// endpoint: split a page once, before activity retention can evict the prompt.
export async function advanceHistory(api, pane, signal, restart = false) {
  const split = !api.conversation;
  const key = split || pane.mode === 'activity' ? 'activity' : 'conversation';
  const current = restart ? emptyView() : pane[key];
  const page = await readHistory(key === 'activity' ? api.events : api.conversation, pane.id, current, key, signal);
  signal.throwIfAborted();
  if (restart) page.reset = true;
  for (const name of split ? ['conversation','activity'] : [key]) {
    const events = page.events.filter(event => event.kind.startsWith('message.') === (name === 'conversation'));
    const previous = pane[name];
    const next = mergeEventPage(previous, { ...page, events }, name);
    pane.gap ||= next.gap;
    if (!previous.loaded || previous.error || next.events !== previous.events || next.tools !== previous.tools || previous.cursor !== next.cursor ||
        next.snapshotVersion !== previous.snapshotVersion || next.windowVersion !== previous.windowVersion || next.hasMore !== previous.hasMore || next.scanLimited !== previous.scanLimited ||
        previous.observationDetails !== next.observationDetails || next.gap !== previous.gap || next.clipped !== previous.clipped) {
      pane[name] = { ...next, loaded: true };
    }
  }
  return page.hasMore;
}


export function resultSource(job, api) {
  if (job.transport === 'desktop-bridge' || job.jobId.startsWith('djob-')) return 'desktop';
  return api.result && job.state === 'completed' ? 'saved' : 'conversation';
}

export function accessLost(error) {
  return ['JOB_NOT_FOUND','monitor/job-not-found','monitor/forbidden'].includes(error?.code);
}

// The single timer tracks the catalog and the individual visible cursors.
// An in-flight list removes only its own deadline.
export function watchBoard(board, api, render, timers = globalThis, routeJob = () => {}) {
  const {state} = board;
  const active = new Map(), manual = new Map(), catchUp = new Map(), checks = new Map();
  let visible = false, disposed = false, timer, listing, due = 0, immediate = false;
  const now = () => timers.performance.now();
  function schedule() {
    timers.clearTimeout(timer);
    if (disposed || !visible) return;
    const deadline = immediate ? 0 : Math.min(listing ? Infinity : due, ...catchUp.values());
    if (deadline === Infinity) return;
    timer = timers.setTimeout(tick, Math.max(0, deadline - now()));
  }
  function refresh(catalog = true) {
    if (catalog) due = 0;
    immediate = true;
    schedule();
  }
  function stopRead(id) {
    active.get(id)?.controller.abort();
    active.delete(id);
    catchUp.delete(id);
    manual.delete(id);
  }
  function cancel() {
    timers.clearTimeout(timer);
    listing?.abort();
    listing = null;
    for (const id of active.keys()) stopRead(id);
    for (const check of checks.values()) check.abort();
    checks.clear(); manual.clear(); catchUp.clear();
  }
  function revoke(id, error, origin) {
    if (!id || error.code === 'monitor/forbidden') {
      cancel();
      board.revoke();
      immediate = false;
      due = now() + pollDelay([]);
    } else {
      // A concurrent history/authorization denial is newer than the pending
      // catalog. Don't let its late response reinsert the denied job.
      if (listing && listing.signal !== origin) {
        listing.abort();
        listing = null;
        due = now() + pollDelay(state.jobs);
      }
      stopRead(id);
      checks.get(id)?.abort();
      checks.delete(id);
      board.revoke(id);
    }
    render();
    schedule();
  }
  function reconcile() {
    const ids = board.visible();
    for (const [id, read] of active) {
      const p = board.panes.get(id);
      if (!ids.includes(id) || read.pane !== p || read.mode !== p.mode || (!manual.has(id) && p.paused)) stopRead(id);
    }
    for (const id of catchUp.keys()) if (!ids.includes(id)) catchUp.delete(id);
    for (const id of manual.keys()) if (!ids.includes(id)) manual.delete(id);
    return ids;
  }
  async function checkAccess(id) {
    if (checks.has(id)) return;
    const check = new AbortController();
    checks.set(id,check);
    try {
      const job = await api.lookup(id,check.signal);
      if (check.signal.aborted) return;
      if (!inMonitorProject(job,state.project)) { revoke(id,{code:'JOB_NOT_FOUND'}); return; }
      if (board.panes.has(id)) {
        board.pane(id).job = job;
      }
      render();
    } catch (error) {
      if (check.signal.aborted) return;
      if (accessLost(error)) revoke(id,error);
      else { state.error = true; render(); }
    } finally {
      if (checks.get(id) === check) checks.delete(id);
    }
  }
  async function read(id) {
    const p = board.pane(id);
    const job = state.jobs.find(j=>j.jobId===id) || p.job;
    const request = manual.get(id);
    catchUp.delete(id);
    if (!job || active.has(id) || (!request && (p.paused || p.manual))) return;
    p.job = job;
    p.gap = observationGap(p.gap,job);
    if (p.mode === 'result' && resultSource(job,api) !== 'conversation') {
      if (manual.delete(id)) render();
      return;
    }
    const view = p.mode === 'activity' ? 'activity' : 'conversation';
    const before = p.conversation.events;
    const controller = new AbortController();
    active.set(id,{controller,pane:p,mode:p.mode});
    try {
      let more = request === 'previous' ? p.conversation.hasMore : await advanceHistory(api,p,controller.signal,request === 'restart');
      // Never mix cursors between turns. Older windows are immutable while
      // their catalog records are unchanged. Bound automatic backfill per pane.
      if (p.mode === 'conversation' && (!request || request==='previous') && !p.paused && !p.manual) {
        const earlier = board.previous(id);
        for (const key of p.past.keys()) if (!earlier.some(j=>j.jobId===key)) p.past.delete(key);
        let budget = 3;
        if (earlier.length && !p.past.size) render();
        // Give unread pages priority over retries. A failed turn must not
        // starve older turns or drive the fast catch-up timer on its own.
        const failed = j => !!p.past.get(j.jobId)?.conversation.error;
        for (const job of earlier.reverse().sort((a,b) => failed(a)-failed(b))) {
          let turn = p.past.get(job.jobId);
          if (controller.signal.aborted || !state.jobs.includes(job)) break;
          if (!turn) {
            turn = {id:job.jobId,job,mode:'conversation',conversation:emptyView(),activity:emptyView()};
            p.past.set(job.jobId,turn);
          }
          if (turn.conversation.loaded && !turn.conversation.hasMore && !turn.conversation.error) continue;
          if (budget === 0) { if (!turn.conversation.error) more=true; break; }
          budget--;
          try {
            more = await advanceHistory(api,turn,controller.signal) || more;
          } catch (error) {
            if (controller.signal.aborted) return;
            if (accessLost(error)) { revoke(job.jobId,error); return; }
            turn.conversation = {...turn.conversation,error:true};
          }
        }
      }
      if (!controller.signal.aborted && !p.paused && !p.manual) {
        // Poll only the visible ACP conversation cursor between catalog scans.
        // Keep backfill faster than live output and leave idle peers alone.
        if (more) catchUp.set(id,now()+pollDelay(state.jobs,{hasMore:true}));
        else if (!p.reading && p.mode==='conversation' && job.transport==='acp' && isActiveJob(job)) {
          const events = p.conversation.events;
          const streaming = events !== before && events.at(-1)?.kind === 'message.delta';
          catchUp.set(id,now()+(streaming ? 150 : 350));
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (accessLost(error)) { revoke(id,error); return; }
      p[view] = {...p[view],error:true};
    } finally {
      if (!controller.signal.aborted) {
        active.delete(id);
        manual.delete(id);
        render();
        schedule();
      }
    }
  }
  // A scoped page cannot establish that an explicit link is revoked. Resolve
  // the exact ID under the same authorization before changing projects.
  async function resolveLink(snapshot, signal) {
    const target = state.pendingHost;
    const listed = snapshot.jobs.find(j => j.jobId === target);
    let job;
    try { job = listed || await api.lookup(target,signal); }
    catch (error) {
      if (signal.aborted || state.pendingHost !== target) return;
      if (!accessLost(error)) throw error;
      revoke(target,error,signal);
      return;
    }
    if (signal.aborted || state.pendingHost !== target) return;
    routeJob(job);
    if (!signal.aborted && !listed && inMonitorProject(job,state.project)) return job;
  }
  async function tick() {
    if (!visible || disposed) return;
    const regular = !listing && now() >= due;
    const all = regular || immediate;
    immediate = false;
    const tasks = [];
    if (regular) {
      const control = listing = new AbortController();
      schedule();
      try {
        const snapshot = await api.list({limit:100,...(state.project && {cwd:state.project})},control.signal);
        if (control.signal.aborted) return;
        const linked = state.pendingHost && api.lookup ? await resolveLink(snapshot,control.signal) : undefined;
        if (control.signal.aborted) return;
        board.updateCatalog(snapshot,linked);
        state.error = false;
        // Partial catalogs cannot tell an expired grant from a task outside
        // the first page. Check missing scopes even while reading is paused.
        if (api.lookup) {
          const missing = new Set(board.panes.keys());
          for (const p of board.panes.values()) for (const id of p.past.keys()) missing.add(id);
          for (const j of snapshot.jobs) missing.delete(j.jobId);
          if (linked) missing.delete(linked.jobId);
          for (const [id,check] of checks) if (!missing.has(id)) {check.abort();checks.delete(id);}
          for (const id of missing) if (id) tasks.push(checkAccess(id));
        }
      } catch (error) {
        if (control.signal.aborted) return;
        if (accessLost(error)) { revoke(undefined,error); return; }
        state.error = true;
      } finally {
        if (listing===control) {
          listing = null;
          due = now()+pollDelay(state.jobs);
        }
      }
      render();
    }
    board.trim();
    for (const id of reconcile()) {
      if (all || manual.has(id) || catchUp.get(id)<=now()) tasks.push(read(id));
    }
    // Other columns and the catalog can refresh before a slow pane settles.
    schedule();
    await Promise.all(tasks);
  }
  return {
    refresh, revoke,
    select(id) {
      if (!id || id === state.lastHost) return;
      listing?.abort();
      listing = null;
      board.host(id);
      refresh();
    },
    setProject(project) {
      cancel();
      board.resetProject(project);
      refresh();
    },
    paging: id => manual.has(id),
    page(id, action, displayed) {
      if (manual.has(id)) return;
      stopRead(id);
      const p=board.pane(id);
      if (displayed) {
        p.manual=true; p.reading=false;
        Object.assign(p,displayed);
      }
      manual.set(id,action);
      refresh(false);
    },
    invalidate(catalog=false) { reconcile(); refresh(catalog); },
    visible(value) {
      if (visible===value) return;
      visible=value;
      if (visible) refresh(); else cancel();
    },
    dispose() { disposed=true; cancel(); },
  };
}
