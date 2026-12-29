import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdtemp, mkdir, readFile, writeFile, appendFile, truncate, rename, unlink, rm, stat, utimes } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { createStore } from './store.mjs';
import { createCollaborationReader, createCollaborationService } from './index.mjs';

const line = (events, job, result) => JSON.stringify({ schemaVersion: 1, job, events, result }) + '\n';
const corrupt = { code: 'STORE_CORRUPT' };
const metadata = { limit: 0 };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'collab-incremental-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'jobs'));
  const id = `job-${randomUUID()}`, path = join(root, 'jobs', `${id}.jsonl`);
  const job = { schemaVersion: 1, jobId: id, channelId: 'ch-' + 'a'.repeat(64), requestId: 'fixture', backend: 'codex',
    cwd: root, session: 'fixture', state: 'running', version: 2, createdAt: 'now', updatedAt: 'now',
    owner: { pid: process.pid, host: hostname(), token: 'fixture' }, payloadHash: 'a'.repeat(64) };
  const event = (seq, patch) => ({ schemaVersion: 1, channelId: job.channelId, jobId: id, requestId: job.requestId,
    seq, occurredAt: '2026-01-01T00:00:00.000Z', kind: 'tool.updated', actor: { backend: job.backend, role: 'assistant' },
    visibility: 'public', payload: { status: 'in_progress', toolKind: 'execute' }, toolCallId: `fixture-tool-${seq}`, ...patch });
  const writer = createStore(root), reader = createStore(root, { readOnly: true });
  const append = (events, state, result) => writer.transaction(() => writer.append(id, { events, job: state, result }));
  return { root, path, job, id, event, reader, writer, append };
}

// Count deserialized journal rows, not elapsed time: disk/AV/fsync speed is irrelevant.
// This test runs in its own node:test file process and restores the mock at exit.
function parseCounter(t) {
  const parse = JSON.parse;
  let rows = 0;
  t.mock.method(JSON, 'parse', function (text, ...args) {
    if (typeof text === 'string' && text.startsWith('{"schemaVersion":1,') && text.includes('"events":')) rows++;
    return parse(text, ...args);
  });
  return () => rows;
}

test('19,741 events / 1,795 synthetic batches: only new rows parse on append, poll and paged replay', async t => {
  const { path, id, job, event, reader, writer, append } = await fixture(t);
  const count = 19741, rows = [];
  for (let i = 0; i < count; i += 11) {
    const events = Array.from({ length: Math.min(11, count - i) }, (_, n) => event(i + n + 1));
    rows.push(line(events, i === 0 ? job : undefined));
  }
  assert.equal(rows.length, 1795);
  await writeFile(path, rows.join(''));
  const bytes = (await stat(path)).size;
  const parses = parseCounter(t);
  for (const store of [writer, reader]) {
    const warm = await store.read(id, metadata);
    assert.equal(warm.eventCount, count); assert.equal(warm.validBytes, bytes); assert.deepEqual(warm.events, []);
  }
  const cold = parses();
  assert.equal(cold, rows.length * 2);
  for (let i = 1; i <= 4; i++) {
    const seq = count + i;
    const input = event(seq);
    await append([input]);
    input.payload.status = 'not on disk';
    const [poll, page] = await Promise.all([writer.read(id, metadata), writer.read(id, { afterSeq: seq - 1, limit: 1 })]);
    assert.equal(poll.eventCount, seq); assert.equal(page.events[0].payload.status, 'in_progress');
  }
  assert.equal(parses() - cold, 4, 'writer should parse only its four durable new batches');
  const tail = await reader.read(id, { afterSeq: count, limit: 4 });
  assert.deepEqual(tail.events.map(e => e.seq), [count + 1, count + 2, count + 3, count + 4]);
  assert.equal(parses() - cold, 8, 'independent reader should validate only the four new records');
  const beforePages = parses();
  let pageCount = 0;
  for (let cursor = 0; cursor < count + 4; cursor += 500) {
    const page = await reader.read(id, { afterSeq: cursor, limit: 500, includeGaps: true });
    assert.equal(page.events[0].seq, cursor + 1); assert.equal(page.events.length, Math.min(500, count + 4 - cursor));
    assert.deepEqual(page.gapEvents, []); pageCount++;
  }
  assert.equal(parses(), beforePages);
  t.diagnostic(JSON.stringify({ bytes, events: count, batches: rows.length, coldRowsPerStore: cold / 2, newRowsPerStore: 4, pageCount, reparsedRows: parses() - beforePages }));
});

// Isolate the file timing between stat/open/read without wall-clock sleeps.
async function withJournalHooks(t, hooks, run) {
  const mocks = Object.entries(hooks).map(([name, wrap]) => t.mock.method(fs, name, wrap(fs[name])));
  syncBuiltinESMExports();
  try { await run(); } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
}

// Use real files and count actual body reads. Only normalize clock precision,
// so a coarse filesystem does not turn this into a test of timestamp fallback.
async function withCatalogReads(t, root, run) {
  const reads = [];
  const journal = name => typeof name === 'string' && name.startsWith(join(root, 'jobs')) && name.endsWith('.jsonl');
  const settled = stamp => ({ ...stamp, ino: stamp.ino || 1n, ctimeNs: 1n, mtimeNs: 1n });
  await withJournalHooks(t, {
    stat: original => async (name, opts) => {
      const stamp = await original(name, opts);
      return journal(name) && opts?.bigint ? settled(stamp) : stamp;
    },
    open: original => async (name, ...args) => {
      const handle = await original(name, ...args);
      if (journal(name) && args[0] === 'r') {
        const inspect = handle.stat.bind(handle);
        handle.stat = async opts => settled(await inspect(opts));
        const read = handle.read.bind(handle);
        handle.read = async (...params) => {
          const result = await read(...params);
          if (result.bytesRead) reads.push(name);
          return result;
        };
      }
      return handle;
    },
  }, () => run(reads));
}

test('70 stable histories survive event eviction, recheck both scopes and only reread changed journals', async t => {
  const { root, job } = await fixture(t);
  const jobs = Array.from({ length: 70 }, (_, i) => ({ ...job, jobId: `job-${randomUUID()}`,
    createdAt: String(i).padStart(2, '0'), state: 'completed', observationGap: true }));
  const path = j => join(root, 'jobs', `${j.jobId}.jsonl`);
  const result = { answer: 'BODY_SENTINEL', limitations: [], eventGap: { code: 'SINK_TIMEOUT', droppedEvents: 3, deliveryUncertain: true } };
  for (const j of jobs) await writeFile(path(j), line([], j, result));
  let hidden, allowed, scopes = 0, grants = 0;
  const reader = createCollaborationReader({ root, canAccess(j) { scopes++; return j.jobId !== hidden; } });
  const authorize = async j => { grants++; return !allowed || j.jobId === allowed; };
  const service = createCollaborationService({ root, execute: assert.fail });
  t.after(() => service.close());
  await withCatalogReads(t, root, async reads => {
    const first = await reader.list({ limit: 1, authorize });
    assert.equal(first.hasMore, true);
    assert.equal(first.jobs[0].jobId, jobs[69].jobId);
    assert.equal(first.jobs[0].observationDetails.reasons[0].droppedEvents, 3);
    assert.doesNotMatch(JSON.stringify(first), /BODY_SENTINEL/);
    first.jobs[0].observationDetails.reasons.length = 0;
    assert.equal(scopes, 70); assert.equal(grants, 2);
    assert.equal(reads.length, 70);
    reads.length = 0;
    hidden = jobs[69].jobId; allowed = jobs[0].jobId;
    const second = await reader.list({ limit: 1, authorize });
    assert.equal(second.jobs[0].jobId, allowed);
    assert.equal(second.hasMore, false);
    assert.equal(scopes, 140); assert.equal(grants, 71);
    assert.deepEqual(reads, []);
    hidden = allowed = undefined;
    assert.equal((await reader.status(jobs[69].jobId)).observationDetails.reasons[0].droppedEvents, 3);
    for (const j of jobs) await reader.events({ jobId: j.jobId });
    assert.equal(reads.length, 70, 'a catalog scan must not retain terminal journal bodies');
    reads.length = 0;
    assert.equal((await reader.list({ limit: 100 })).jobs.length, 70);
    assert.deepEqual(reads, []);
    await appendFile(path(jobs[0]), line([], undefined, { answer: 'new', limitations: [] }));
    const pages = await Promise.all([reader.list({ limit: 100 }), reader.list({ limit: 100 })]);
    for (const page of pages) assert.equal(page.jobs.at(-1).observationDetails.final.characters, 3);
    assert.deepEqual(reads, [path(jobs[0])]);
    reads.length = 0;
    for (let i = 0; i < 2; i++) assert.equal((await service.list({ limit: 100 })).jobs.length, 70);
    assert.equal(reads.length, 70, 'service list also reuses its own summaries');
    reads.length = 0;
    await unlink(path(jobs[0]));
    await appendFile(path(jobs[1]), 'broken\n');
    const partial = await reader.list({ limit: 100 });
    assert.equal(partial.jobs.length, 68);
    assert.equal(partial.unavailableCount, 1);
    assert.deepEqual(reads, [path(jobs[1])]);
    await assert.rejects(service.list(), corrupt);
  });
});

test('catalog projects owner loss on every poll, preserving gap evidence and incomplete tails', async t => {
  const { root, job, id, event, path, reader: store } = await fixture(t);
  const gap = event(1, { kind: 'observation.gap', payload: { code: 'EVENT_LIMIT', reason: 'PRIVATE_SENTINEL' } });
  await writeFile(path, line([gap], job));
  const reader = createCollaborationReader({ root });
  let dead = false;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, job.owner.pid); assert.equal(signal, 0);
    if (dead) throw Object.assign(new Error(), { code: 'ESRCH' });
    return true;
  });
  await withCatalogReads(t, root, async reads => {
    const current = async () => (await reader.list()).jobs[0];
    assert.equal((await current()).state, 'running');
    dead = true;
    const lost = await current();
    assert.equal(lost.state, 'unknown'); assert.equal(lost.storedState, 'running');
    assert.deepEqual(lost.observationDetails.reasons.map(r => r.code), ['EVENT_LIMIT', 'OWNER_UNAVAILABLE']);
    assert.deepEqual(reads, [path]);
    await appendFile(path, 'torn');
    const torn = await current();
    assert.deepEqual(torn.observationDetails.reasons.map(r => r.code), ['EVENT_LIMIT', 'INCOMPLETE_JOURNAL']);
    assert.deepEqual(await current(), torn);
    assert.deepEqual(reads, [path, path]);
    const summary = await store.read(id, { summary: true });
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_SENTINEL/);
    assert.equal(summary.tail, true); assert.equal(summary.eventCount, 1);
  });
});

test('settled high-resolution stamps skip journal reads on repeated local commits and polls', async t => {
  const { path, id, job, event, reader, writer, append } = await fixture(t);
  await writeFile(path, line([event(1)], job));
  let reads = 0;
  // Simulate a high-resolution filesystem even on runners with a coarse clock.
  // Every real change to size/identity still invalidates the cache.
  const settled = value => ({ ...value, ino: value.ino || 1n, ctimeNs: 1n, mtimeNs: 1n });
  await withJournalHooks(t, {
    stat: original => async (name, opts) => name === path ? settled(await original(name, opts)) : original(name, opts),
    readFile: original => (name, ...args) => {
      if (name === path) reads++;
      return original(name, ...args);
    },
    open: original => async (name, ...args) => {
      const handle = await original(name, ...args);
      if (name === path) {
        if (args[0] === 'r') reads++;
        const inspect = handle.stat.bind(handle);
        handle.stat = async opts => settled(await inspect(opts));
      }
      return handle;
    },
  }, async () => {
    for (const store of [reader, writer]) await store.read(id, metadata);
    for (let i = 2; i <= 5; i++) {
      await append([event(i)]);
      assert.equal((await writer.read(id, metadata)).eventCount, i);
    }
    assert.equal(reads, 2, 'only two cold loads');
    for (let i = 0; i < 4; i++) assert.equal((await reader.read(id, metadata)).eventCount, 5);
    assert.equal(reads, 3, 'verify unknown growth once; unchanged polls do no reads');
  });
});

test('poll takes a bounded snapshot during external growth and validates the next suffix', async t => {
  const { path, id, job, event, reader } = await fixture(t);
  const first = line([event(1)], job);
  await writeFile(path, first);
  let next = 2;
  await withJournalHooks(t, { open: original => async (name, ...args) => {
    if (name === path) await appendFile(path, line([event(next++)]));
    return original(name, ...args);
  } }, async () => {
    for (let i = 1; i <= 4; i++) {
      const page = await reader.read(id, { afterSeq: i - 1 });
      assert.equal(page.eventCount, i);
      assert.deepEqual(page.events.map(e => e.seq), [i]);
      assert.equal(page.tail, false);
    }
  });
  assert.equal((await reader.read(id, metadata)).eventCount, 5);
  await appendFile(path, 'bad\n');
  await assert.rejects(reader.read(id, metadata), corrupt);
});

test('an ambiguous cached stamp cannot become trusted by waiting out a same-size edit', async t => {
  const { path, id, job, event, reader, writer, append } = await fixture(t);
  const first = line([event(1)], job);
  await writeFile(path, first);
  const stamp = await stat(path, { bigint: true });
  let now = Number(stamp.ctimeNs / 1000000n);
  t.mock.method(Date, 'now', () => now);
  await withJournalHooks(t, { stat: original => (name, opts) => name === path ? stamp : original(name, opts) }, async () => {
    for (const store of [reader, writer]) await store.read(id, metadata);
    await reader.read(id, { summary: true });
    await writeFile(path, first.replace('"seq":1', '"seq":7'));
    now += 1000;
    await assert.rejects(reader.read(id, { summary: true }), corrupt);
    await assert.rejects(reader.read(id, metadata), corrupt);
    await assert.rejects(append([event(2)]), corrupt);
  });
});

test('partial UTF-8 tails stay visible and never count as a complete cancellation or terminal receipt', async t => {
  const { path, id, job, event, writer, reader, append } = await fixture(t);
  const first = line([event(1)], job);
  const last = Buffer.from(line([event(2, { kind: 'message.completed', payload: { text: '最后一行' } })],
    { ...job, state: 'completed', version: 3 }, { answer: '最后一行', limitations: [] }));
  const cut = last.indexOf('最后') + 1;
  await writeFile(path, first);
  await reader.read(id); await writer.read(id);
  await appendFile(path, last.subarray(0, cut));
  const torn = await readFile(path);
  for (const store of [reader, writer]) {
    const view = await store.read(id);
    assert.equal(view.tail, true); assert.equal(view.validBytes, Buffer.byteLength(first));
    assert.equal(view.eventCount, 1); assert.equal(view.job.state, 'running'); assert.equal(view.result, null);
  }
  await assert.rejects(append([event(2)]), corrupt);
  await assert.rejects(reader.append(id, { events: [] }), { code: 'READ_ONLY' });
  await assert.rejects(reader.repairTail(id, Buffer.byteLength(first)), { code: 'READ_ONLY' });
  assert.deepEqual(await readFile(path), torn);
  await appendFile(path, last.subarray(cut, -1));
  assert.equal((await reader.read(id)).tail, true, 'even valid JSON without newline is uncommitted');
  await appendFile(path, '\n');
  await assert.rejects(writer.transaction(() => writer.repairTail(id, Buffer.byteLength(first))), { code: 'STORE_CHANGED' });
  for (const store of [reader, writer]) {
    const view = await store.read(id);
    assert.equal(view.tail, false); assert.equal(view.job.state, 'completed'); assert.equal(view.result.answer, '最后一行');
    assert.equal(view.events[1].payload.text, '最后一行'); assert.equal(view.validBytes, Buffer.byteLength(first) + last.length);
  }
});

test('cache rejects corrupt prefix edits even with growth; truncation, replacement and deletion invalidate snapshots', async t => {
  const { path, id, job, event, writer, reader, append } = await fixture(t);
  const first = line([event(1)], job), next = line([event(2)], { ...job, state: 'cancelling', version: 3 });
  await writeFile(path, first + next);
  for (const store of [writer, reader]) assert.equal((await store.read(id)).job.state, 'cancelling');
  await truncate(path, Buffer.byteLength(first));
  for (const store of [writer, reader]) assert.equal((await store.read(id)).eventCount, 1);
  const replacement = first.replace('in_progress', 'replacement');
  assert.equal(replacement.length, first.length);
  await writeFile(path + '.new', replacement); await rename(path + '.new', path);
  for (const store of [writer, reader]) assert.equal((await store.read(id)).events[0].payload.status, 'replacement');
  for (const growth of ['', next]) {
    const before = await stat(path);
    const bad = replacement.replace('"seq":1', '"seq":7') + growth;
    await writeFile(path, bad); await utimes(path, before.atime, before.mtime);
    await assert.rejects(reader.read(id, metadata), corrupt);
    await assert.rejects(append([event(growth ? 3 : 2)]), corrupt);
    assert.equal(await readFile(path, 'utf8'), bad);
    await writeFile(path, first); await reader.read(id); await writer.read(id);
  }
  await unlink(path);
  await assert.rejects(reader.read(id), { code: 'JOB_NOT_FOUND' });
  await assert.rejects(append([event(2)]), { code: 'JOB_NOT_FOUND' });
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('strict suffix checks cover event identity, job identity and updateCount; no partial commits on later errors', async t => {
  const { path, id, job, event, reader, writer, append } = await fixture(t);
  await assert.rejects(writer.transaction(() => writer.append(id, {
    job, events: [event(1, { payload: { updateCount: 1 } })],
  }, true)), corrupt);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  const first = line([event(1, { payload: { updateCount: 2 } })], job);
  const second = line([event(2, { payload: { updateCount: 256 } })]);
  const invalid = [
    'not json\n', '\n', line([], false), line([], undefined, 0),
    line([event(4)]), line([event(3, { requestId: 'other' })]), line([event(3, { jobId: 'other' })]),
    line([event(3, { channelId: 'other' })]), line([event(3, { privateField: 'forbidden' })]),
    line([], { ...job, channelId: 'other' }), line([], { ...job, requestId: 'other' }),
    line([], { ...job, metadataOnly: true, sourceBackend: 'dsh', transport: 'acp' }),
    ...['tool.started', 'tool.failed', 'tool.completed'].map(kind => line([event(3, { kind, payload: { updateCount: 2 } })])),
    ...[0, 1, 2.5, 257, '2', true, null].map(updateCount => line([event(3, { payload: { updateCount } })])),
  ];
  for (const bad of invalid) {
    await writeFile(path, first);
    assert.equal((await reader.read(id)).eventCount, 1);
    await appendFile(path, second + bad);
    await assert.rejects(reader.read(id, { limit: 1 }), corrupt);
    await assert.rejects(reader.read(id, metadata), corrupt);
    assert.equal(await readFile(path, 'utf8'), first + second + bad);
  }
  const malformed = Buffer.from(line([event(3)]));
  malformed[malformed.indexOf('in_progress')] = 0xff;
  await writeFile(path, Buffer.concat([Buffer.from(first + second), malformed]));
  await assert.rejects(reader.read(id, metadata), corrupt);
  await writeFile(path, first + second);
  assert.deepEqual((await reader.read(id)).events.map(e => e.payload.updateCount), [2, 256]);
  await writer.read(id);
  await assert.rejects(append([event(3, { payload: { updateCount: 1 } })]), corrupt);
  assert.equal(await readFile(path, 'utf8'), first + second);
});

test('cross-store cancellation and serialized polls see independent snapshots including gaps outside the page', async t => {
  const { path, id, job, event, root, writer, reader } = await fixture(t);
  await writeFile(path, line([event(1, { kind: 'observation.gap', payload: { code: 'SINK_TIMEOUT' } })], job));
  const other = createStore(root);
  await reader.read(id); await writer.read(id);
  const transition = { ...job, state: 'cancelling', version: 3 };
  await other.transaction(() => other.append(id, { job: transition, events: [event(2, { kind: 'job.cancelling', payload: { state: 'cancelling' } })] }));
  assert.equal((await writer.read(id, metadata)).job.state, 'cancelling');
  const result = { answer: '', limitations: ['fixture'] };
  const before = await writer.read(id);
  await writer.transaction(async () => {
    const writing = writer.append(id, { job: { ...job, state: 'cancelled', version: 4 }, events: [event(3)], result });
    const poll = writer.read(id, metadata);
    await writing;
    assert.equal((await poll).eventCount, 3);
  });
  assert.equal(before.events.length, 2);
  result.limitations[0] = 'mutated';
  for (const store of [writer, reader]) {
    const view = await store.read(id, { afterSeq: 2, limit: 1, includeGaps: true });
    assert.equal(view.job.state, 'cancelled'); assert.deepEqual(view.result.limitations, ['fixture']);
    assert.deepEqual(view.gapEvents.map(e => e.seq), [1]); assert.deepEqual(view.events.map(e => e.seq), [3]);
    view.job.owner.token = 'changed'; view.events[0].actor.role = 'changed'; view.result.limitations.push('changed'); view.gapEvents[0].payload.code = 'changed';
    const fresh = await store.read(id);
    assert.equal(fresh.job.owner.token, 'fixture'); assert.equal(fresh.events[2].actor.role, 'assistant');
    assert.deepEqual(fresh.result.limitations, ['fixture']); assert.equal(fresh.events[0].payload.code, 'SINK_TIMEOUT');
    assert.equal(Object.hasOwn(fresh, 'gapEvents'), false);
  }
});
