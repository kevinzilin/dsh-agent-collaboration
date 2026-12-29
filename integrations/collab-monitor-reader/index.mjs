import { lstat, realpath, open, readdir, mkdir, link, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { publicText } from '../collab-core/projection.mjs';
import { publicObservationDetails } from '../collab-core/observation-details.mjs';
import { desktopReplyDetails, desktopResult } from '../collab-core/desktop-result.mjs';

// Desktop snapshots are retained public observations, never an independent result.
function desktopObservation(job, gap = job.gap) {
  const { truncated, failureCode } = job.events ? desktopReplyDetails(job) : job;
  const reasons = [];
  if (job.reason === 'window-limit') reasons.push({ code: 'EVENT_LIMIT' });
  if (truncated === true) reasons.push({ code: 'SOURCE_TRUNCATED' });
  return publicObservationDetails({ schemaVersion: 1, sourceGap: gap === true, reasons,
    reasonUnknown: gap === true && job.reason !== 'window-limit',
    ...(job.state === 'failed' && failureCode === 'EMPTY_RESPONSE' && { failureCode }),
    final: { availability: 'unknown' }, snapshotRetention: job.baseSeq > 0 });
}

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const desktopId = new RegExp(`^djob-${uuid}$`), nativeId = new RegExp(`^job-${uuid}$`), pairId = new RegExp(`^${uuid}$`);
const fail = (code = 'STORE_CORRUPT') => { throw Object.assign(new Error(`Monitor read unavailable (${code}).`), { code }); };
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const exact = (x, keys) => object(x) && Object.keys(x).every(k => keys.includes(k));
const nat = n => Number.isSafeInteger(n) && n >= 0;
const id = x => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const date = x => typeof x === 'string' && x.length <= 64 && Number.isFinite(Date.parse(x));
const states = ['accepted', 'running', 'completed', 'failed', 'cancelled', 'unknown'];
const scope = ['jobId', 'grantId', 'hostInstanceId', 'sessionId', 'clientId'];
const sameScope = (a, b) => scope.every(k => a?.[k] === b?.[k]);
const normalized = x => process.platform === 'win32' ? resolve(x).toLowerCase() : resolve(x);
const rootPath = root => { if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) fail('INVALID_ROOT'); return resolve(root); };
async function safeRoot(root) {
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || normalized(await realpath(root)) !== normalized(root)) fail();
}
async function readJSON(root, name, max) {
  await safeRoot(root);
  const path = join(root, name), before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > max || normalized(await realpath(path)) !== normalized(path)) fail();
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max || info.dev !== before.dev || info.ino !== before.ino) fail();
    const bytes = Buffer.alloc(max + 1); let size = 0;
    while (size < bytes.length) { const part = await handle.read(bytes, size, bytes.length - size, null); if (!part.bytesRead) break; size += part.bytesRead; }
    if (size > max) fail('STORE_LIMIT');
    const after = await lstat(path);
    if (after.isSymbolicLink() || after.ino !== info.ino || after.dev !== info.dev) fail();
    return JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } catch (error) { if (error instanceof SyntaxError) fail(); throw error; }
  finally { await handle.close(); }
}
async function names(root, pattern, cap) {
  try { await safeRoot(root); const result = (await readdir(root)).filter(n => pattern.test(n)); if (result.length > cap) fail('STORE_LIMIT'); return result; }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
function paging({ afterSeq = 0, limit = 100 } = {}, max = 500) { if (!nat(afterSeq) || !Number.isSafeInteger(limit) || limit < 1 || limit > max) fail('INVALID_INPUT'); return { afterSeq, limit }; }
function listing({ limit = 50, offset = 0 } = {}) { if (!nat(offset) || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 || offset > 10000) fail('INVALID_INPUT'); return { limit, offset }; }
function statusValid(j) {
  return object(j) && desktopId.test(j.jobId) && scope.every(k => id(j[k])) && j.schemaVersion === 1 && states.includes(j.state) && nat(j.version) && date(j.createdAt) && date(j.updatedAt) && id(j.requestId) && /^collab-[a-f0-9]{64}$/.test(j.nativeRequestId) && typeof j.accepted === 'boolean' && typeof j.gap === 'boolean' && nat(j.nextSeq) && nat(j.baseSeq) && j.baseSeq <= j.nextSeq && nat(j.snapshotVersion);
}
function validEvent(e) {
  if (!exact(e, ['id', 'nativeSeq', 'kind', 'actor', 'payload', 'occurredAt', 'visibility', 'seq']) || typeof e.id !== 'string' || e.id.length > 256 || !nat(e.nativeSeq) || !nat(e.seq) || !date(e.occurredAt) || e.visibility !== 'public' || !exact(e.actor, ['role']) || !['system', 'user', 'assistant'].includes(e.actor.role)) return false;
  const p = e.payload;
  if (['message.completed', 'message.delta', 'message.corrected'].includes(e.kind)) return exact(p, ['text', 'truncated', 'interrupted']) && typeof p.text === 'string' && p.text.length <= 100000 && publicText(p.text) === p.text && (p.truncated === undefined || p.truncated === true) && (p.interrupted === undefined || p.interrupted === true);
  if (['tool.started', 'tool.updated', 'tool.completed', 'tool.failed'].includes(e.kind)) return exact(p, ['status']) && (p.status === undefined || ['running', 'pending', 'in_progress', 'completed', 'failed', 'cancelled'].includes(p.status));
  if (['request.accepted', 'job.running', 'job.completed', 'job.failed', 'job.cancelled', 'job.unknown'].includes(e.kind)) return exact(p, ['state', 'reason']) && states.includes(p.state) && (p.reason === undefined || ['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked', 'unknown'].includes(p.reason));
  return false;
}
function validAttribution(a, j) {
  return a === null || (exact(a, ['status', 'requestId', 'grantId', 'messageId', 'queuedSeq', 'consumedSeq', 'turn', 'mixed', 'gap']) && ['unseen', 'queued', 'consumed', 'removed', 'ambiguous'].includes(a.status) && a.requestId === j.nativeRequestId && a.grantId === j.grantId && (a.messageId === null || (typeof a.messageId === 'string' && a.messageId.length <= 256)) && ['queuedSeq', 'consumedSeq', 'turn'].every(k => a[k] === null || nat(a[k])) && typeof a.mixed === 'boolean' && typeof a.gap === 'boolean');
}
function validStored(j) {
  return exact(j, ['schemaVersion', ...scope, 'requestId', 'nativeRequestId', 'payloadHash', 'state', 'version', 'createdAt', 'updatedAt', 'accepted', 'events', 'nextSeq', 'baseSeq', 'snapshotVersion', 'gap', 'attribution', 'cursor', 'reason']) && statusValid(j) && /^[a-f0-9]{64}$/.test(j.payloadHash) && (j.cursor === null || j.cursor === -1 || nat(j.cursor)) && validAttribution(j.attribution, j) && (j.reason === undefined || ['restart-unresolved', 'service-closed', 'follow-ended', 'observation-failed', 'admission-unconfirmed', 'projection-invalid', 'window-limit', 'session-mismatch'].includes(j.reason)) && Array.isArray(j.events) && j.events.length <= 2000 && j.events.every((e, i) => validEvent(e) && e.seq === j.baseSeq + i + 1) && j.nextSeq === j.baseSeq + j.events.length;
}
// Display provenance is not an authorization list. The external registry below is AG-only.
const desktopSource = job => ['antigravity', 'codex'].includes(job.clientId) ? job.clientId : undefined;
/** Safe public projection, shared by owner and externally authorized routes. */
export function desktopJobView(job) {
  if (!statusValid(job)) fail();
  const sourceBackend = desktopSource(job);
  return { schemaVersion: 1, jobId: job.jobId, requestId: job.requestId, backend: 'dsh', transport: 'desktop-bridge', ...(sourceBackend ? { sourceBackend } : {}), session: job.sessionId, cwd: '(DSH owner-paired session)', state: job.state, version: job.version, createdAt: job.createdAt, updatedAt: job.updatedAt, observationGap: job.gap, observationDetails: desktopObservation(job) };
}
function eventView(e, job) {
  return { schemaVersion: 1, jobId: job.jobId, requestId: job.requestId, seq: e.seq, occurredAt: e.occurredAt, kind: e.kind, visibility: 'public', actor: { backend: e.actor.role === 'user' ? (desktopSource(job) ?? 'client') : 'dsh', role: e.actor.role }, ...(e.kind.startsWith('message.') ? { messageId: e.id } : e.kind.startsWith('tool.') ? { toolCallId: e.id } : {}), payload: structuredClone(e.payload) };
}
function eventPage(job, { afterSeq, limit }) {
  const reset = (job.snapshotVersion > 0 && afterSeq <= job.baseSeq) || afterSeq > job.nextSeq;
  const cursor = reset ? job.baseSeq : afterSeq;
  const events = job.events.filter(e => e.seq > cursor).slice(0, limit).map(e => eventView(e, job));
  const nextSeq = events.at(-1)?.seq ?? cursor;
  return { jobId: job.jobId, events, nextSeq, hasMore: nextSeq < job.nextSeq, reset, snapshotVersion: job.snapshotVersion, gap: job.gap, observationGap: job.gap, observationDetails: desktopObservation(job) };
}
function sortedPage(jobs, options, unavailableCount = 0) {
  const { limit, offset } = listing(options);
  const sorted = [...new Map(jobs.map(j => [j.jobId, j])).values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
  return { jobs: sorted.slice(offset, offset + limit), hasMore: sorted.length > offset + limit, unavailableCount, partial: unavailableCount > 0 };
}
/** Owner access only. No grants, pair discovery, writers, locks or recovery. */
export function createDesktopOwnerReader({ root } = {}) {
  root = rootPath(root);
  async function load(jobId) {
    if (!desktopId.test(jobId ?? '')) fail('INVALID_JOB_ID');
    let j; try { j = await readJSON(root, `${jobId}.json`, 4 * 1024 * 1024); } catch (e) { if (e.code === 'ENOENT') fail('JOB_NOT_FOUND'); throw e; }
    if (!validStored(j) || j.jobId !== jobId) fail();
    return j;
  }
  const ownerView = job => { const view = desktopJobView(job); return ['accepted', 'running'].includes(job.state) ? { ...view, storedState: job.state, observationNote: 'Stored public observation; this read-only owner reader does not verify whether the desktop writer is live.' } : view; };
  return {
    async list(options) {
      listing(options); const jobs = []; let unavailable = 0;
      for (const name of await names(root, new RegExp(`^djob-${uuid}\\.json$`), 200)) { try { jobs.push(ownerView(await load(name.slice(0, -5)))); } catch { unavailable++; } }
      return sortedPage(jobs, options, unavailable);
    },
    async status(jobId) { return ownerView(await load(jobId)); },
    async events(args = {}) { const p = paging(args); return eventPage(await load(args.jobId), p); },
    async result(jobId) { const j = await load(jobId); return { jobId, state: j.state, result: desktopResult(j) }; },
  };
}
function routeValid(r) {
  return exact(r, ['schemaVersion', 'pairingId', 'childHandle', 'binding']) && r.schemaVersion === 1 && pairId.test(r.pairingId) && (r.childHandle === undefined || id(r.childHandle)) && exact(r.binding, scope) && scope.every(k => id(r.binding[k])) && desktopId.test(r.binding.jobId) && r.binding.clientId === 'antigravity';
}
const routeArgs = r => ({ pairingId: r.pairingId, ...(r.childHandle === undefined ? {} : { childHandle: r.childHandle }), jobId: r.binding.jobId });
/** Durable non-secret routing is not authorization. register always calls original client status. */
export function createDesktopRouteRegistry({ root, client } = {}) {
  root = rootPath(root); if (typeof client !== 'function') fail('INVALID_INPUT');
  return {
    async get(jobId) {
      if (!desktopId.test(jobId ?? '')) fail('INVALID_JOB_ID');
      let route; try { route = await readJSON(root, `${jobId}.json`, 8192); } catch (e) { if (e.code === 'ENOENT') fail('JOB_NOT_FOUND'); throw e; }
      if (!routeValid(route) || route.binding.jobId !== jobId) fail(); return route;
    },
    async list() {
      const routes = []; let unavailableCount = 0;
      for (const name of await names(root, new RegExp(`^djob-${uuid}\\.json$`), 2000)) { try { routes.push(await this.get(name.slice(0, -5))); } catch { unavailableCount++; } }
      return { routes, unavailableCount };
    },
    async register(input) {
      if (!exact(input, ['pairingId', 'childHandle', 'jobId']) || !pairId.test(input.pairingId) || !desktopId.test(input.jobId) || (input.childHandle !== undefined && !id(input.childHandle))) fail('INVALID_INPUT');
      const status = await client('status', input);
      if (!statusValid(status) || status.jobId !== input.jobId || status.clientId !== 'antigravity') fail('GRANT_SCOPE_MISMATCH');
      const route = { schemaVersion: 1, pairingId: input.pairingId, ...(input.childHandle === undefined ? {} : { childHandle: input.childHandle }), binding: Object.fromEntries(scope.map(k => [k, status[k]])) };
      await mkdir(root, { recursive: true, mode: 0o700 }); await safeRoot(root);
      const path = join(root, `${input.jobId}.json`), temporary = join(root, `${input.jobId}.${randomUUID()}.tmp`);
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(route)); await handle.sync(); } finally { await handle.close(); }
      try {
        // Atomic publish without overwriting an existing identity, including concurrent registration.
        try { await link(temporary, path); }
        catch (e) { if (e.code !== 'EEXIST') throw e; const prior = await this.get(input.jobId); if (JSON.stringify(prior) !== JSON.stringify(route)) fail('GRANT_SCOPE_MISMATCH'); }
      } finally { await unlink(temporary); }
      return { jobId: status.jobId, registered: true };
    },
  };
}
/** External path never touches desktop job files. Every access reauthorizes original pair/child. */
export function createDesktopExternalReader({ registry, client } = {}) {
  if (typeof registry?.get !== 'function' || typeof registry?.list !== 'function' || typeof client !== 'function') fail('INVALID_INPUT');
  async function authorized(jobId) {
    const route = await registry.get(jobId), job = await client('status', routeArgs(route));
    if (job?.clientId !== 'antigravity' || !sameScope(route.binding, job)) fail('GRANT_SCOPE_MISMATCH');
    if (!statusValid(job)) fail();
    return { route, job };
  }
  return {
    async list(options) {
      listing(options); const catalog = await registry.list(), jobs = []; let unavailable = catalog.unavailableCount;
      for (const route of catalog.routes) { try { jobs.push(desktopJobView((await authorized(route.binding.jobId)).job)); } catch { unavailable++; } }
      return sortedPage(jobs, options, unavailable);
    },
    async status(jobId) { return desktopJobView((await authorized(jobId)).job); },
    async events(args = {}) {
      const { afterSeq, limit } = paging(args); const { route, job } = await authorized(args.jobId);
      const page = await client('events', { ...routeArgs(route), afterSeq, limit: Math.min(limit, 200) });
      if (page?.jobId !== job.jobId) fail('GRANT_SCOPE_MISMATCH');
      if (!Array.isArray(page.events) || page.events.length > Math.min(limit, 200) || !page.events.every(validEvent) || !nat(page.nextSeq) || !nat(page.snapshotVersion) || typeof page.reset !== 'boolean' || typeof page.hasMore !== 'boolean' || typeof page.gap !== 'boolean') fail();
      for (let i = 0; i < page.events.length; i++) if ((i > 0 && page.events[i].seq !== page.events[i - 1].seq + 1) || (!page.reset && page.events[i].seq <= afterSeq)) fail();
      if (page.events.length && page.events.at(-1).seq !== page.nextSeq) fail();
      // Compatibility with old desktop writers that reported gap = gap || reset.
      let gap = page.gap || page.observationGap === true;
      if (page.reset && gap) { const latest = (await authorized(args.jobId)).job; if (latest.snapshotVersion === page.snapshotVersion && latest.nextSeq >= page.nextSeq && latest.gap === false && page.observationGap !== true) gap = false; }
      return { jobId: job.jobId, events: page.events.map(e => eventView(e, job)), nextSeq: page.nextSeq, hasMore: page.hasMore, reset: page.reset, snapshotVersion: page.snapshotVersion, gap, observationGap: gap, observationDetails: desktopObservation(job, gap) };
    },
  };
}
/** Explicit adapters keep local owner files and externally validated routes disjoint. */
export function createCompositeReader({ local, desktop } = {}) {
  if (typeof local?.list !== 'function' || typeof desktop?.list !== 'function') fail('INVALID_INPUT');
  const target = jobId => desktopId.test(jobId ?? '') ? desktop : nativeId.test(jobId ?? '') ? local : fail('INVALID_JOB_ID');
  return {
    async list(options) {
      const { limit, offset } = listing(options); const take = limit + offset;
      // Desktop routes carry a placeholder, not a filesystem project.
      if (options?.cwd || options?.projectsOnly) return local.list(options);
      const pages = await Promise.all([local, desktop].map(async reader => {
        try {
          const jobs = []; let page;
          do { page = await reader.list({ limit: Math.min(500, take - jobs.length), offset: jobs.length, ...(reader === local && options?.hostSessionId && {hostSessionId: options.hostSessionId}) }); const seen = new Set(jobs.map(j => j.jobId)); const fresh = page.jobs.filter(j => !seen.has(j.jobId)); jobs.push(...fresh); if (!fresh.length) break; } while (page.hasMore && jobs.length < take);
          return { ...page, jobs };
        } catch { return { jobs: [], hasMore: false, unavailableCount: 1, partial: true }; }
      }));
      const out = sortedPage(pages.flatMap(p => p.jobs), options, pages.reduce((n, p) => n + (p.unavailableCount ?? 0), 0));
      if (pages[0].dispatchProject) out.dispatchProject = pages[0].dispatchProject;
      out.hasMore ||= pages.some(p => p.hasMore); out.partial ||= pages.some(p => p.partial); return out;
    },
    async status(jobId) { return target(jobId).status(jobId); },
    async events(args) { return target(args?.jobId).events(args); },
    async result(jobId) { const reader = target(jobId); if (!reader.result) fail('UNSUPPORTED_READ'); return reader.result(jobId); },
  };
}
