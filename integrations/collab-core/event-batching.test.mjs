import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService, createCollaborationReader } from './index.mjs';
import { sharedSend } from '../../plugins/persistent-agents/shared-send.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const text = value => ({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: value });
async function fixture(t, execute) {
  const root = await mkdtemp(join(tmpdir(), 'collab-batch-'));
  const service = createCollaborationService({ root, execute });
  t.after(async () => { await service.close(); await sleep(100); await rm(root, { recursive: true, force: true }); });
  return { root, service, input: { backend: 'codex', cwd: root, session: 'burst', requestId: 'burst-1', prompt: 'public fixture' } };
}
// Matches the inspected ACPX producer seam: synchronous parser pushes into an
// async-iterator queue without awaiting consumers. No model, network or user data.
function pushSource(count, burst) {
  const items = []; let done = false, wake;
  const producing = (async () => {
    for (let i = 0; i < count; i++) {
      items.push(i % 3 ? { type: 'tool_call', tag: 'tool_call_update', toolCallId: `tool-${i}`, status: 'in_progress', kind: 'execute', rawInput: 'PRIVATE_RAW' } : text(`${i}: public output\n`));
      if (i % 97 === 0) items.push({ type: 'text_delta', stream: 'thought', tag: 'agent_thought_chunk', text: 'PRIVATE_THOUGHT' });
      wake?.(); wake = null;
      if ((i + 1) % burst === 0) await tick();
    }
    done = true; wake?.();
  })();
  return { producing, events: (async function* () { while (!done || items.length) { if (items.length) yield items.shift(); else await new Promise(resolve => { wake = resolve; }); } })() };
}
function runtime(root, source) {
  const handle = { acpxRecordId: 'test-record', backendSessionId: 'test-native', cwd: root };
  const status = { ...handle, details: { cwd: root, closed: false } };
  return { runtime: {
    getStatus: async () => status,
    startTurn: () => ({ events: source.events, promptStarted: Promise.resolve(), result: source.producing.then(() => ({ status: 'completed', stopReason: 'end_turn' })), cancel: async () => {} }),
    shutdown: async () => {},
  } };
}
for (const burst of [1000, 10000]) test(`real sink/core/fsynced temp store preserves 10000 mixed events, parser burst ${burst}`, async t => {
  let callbackBatches = 0, delivery;
  const { root, service, input } = await fixture(t, async (input, { signal, onEvent, onEvents }) => {
    const source = pushSource(10000, burst);
    delivery = await sharedSend({ ...input, signal, argv: ['fixture'], record: { schema: 'acpx.session.v1', acpxRecordId: 'test-record', acpSessionId: 'test-native', name: input.session, cwd: input.cwd, closed: false },
      onEvent: () => assert.fail('batch callback must take precedence'),
      onEvents: events => { callbackBatches++; return onEvents(events); },
    }, runtime(root, source));
    return delivery;
  });
  const began = performance.now();
  const receipt = await service.send(input);
  assert.equal((await service.wait(receipt.jobId, 30000)).job.state, 'completed');
  const elapsedMs = Math.round(performance.now() - began);
  assert.equal(delivery.eventGap, undefined);
  const journal = await readFile(join(root, 'jobs', `${receipt.jobId}.jsonl`), 'utf8');
  const records = journal.trimEnd().split('\n').map(JSON.parse);
  const events = records.flatMap(record => record.events);
  const live = events.filter(e => ['message.delta', 'tool.updated'].includes(e.kind));
  assert.equal(live.length, 10000);
  for (let i = 0; i < live.length; i++) assert.equal(i % 3 ? live[i].toolCallId : live[i].payload.text, i % 3 ? `tool-${i}` : `${i}: public output\n`);
  assert.deepEqual(events.map(e => e.seq), Array.from({ length: events.length }, (_, i) => i + 1));
  assert.ok(events.findIndex(e => e.kind === 'job.completed') > events.indexOf(live.at(-1)));
  assert.ok(!journal.includes('PRIVATE_'));
  assert.ok(callbackBatches < 100, `batch callbacks=${callbackBatches}`);
  assert.ok(records.length < 100, `journal appends=${records.length}`);
  t.diagnostic(JSON.stringify({ publicEvents: live.length, burst, callbackBatches, journalAppends: records.length, eventBatchRecords: records.filter(record => !record.job && !record.result).length, elapsedMs }));
});

test('non-awaiting callback flood is bounded, fails closed, and has no late terminal events', async t => {
  let aborted = false;
  const { root, service, input } = await fixture(t, async (_, { onEvent, signal }) => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    for (let i = 0; i < 10000; i++) onEvent(text(`${i}`));
    return { text: 'must not claim success' };
  });
  const job = await service.send(input);
  assert.equal((await service.wait(job.jobId, 5000)).job.state, 'unknown');
  assert.equal(aborted, true);
  const records = (await readFile(join(root, 'jobs', `${job.jobId}.jsonl`), 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.ok(records.flatMap(r => r.events).length < 2055);
  assert.match((await service.result(job.jobId)).result.limitations.join(' '), /collection or persistence failed/);
});

test('acknowledgement microtasks cannot strand a new callback behind an idle worker', async t => {
  const { root, service, input } = await fixture(t, async (_, { onEvent }) => {
    for (let i = 0; i < 50; i++) {
      await onEvent(text(`${i}:first`));
      queueMicrotask(() => onEvent(text(`${i}:microtask`)));
      await Promise.resolve();
    }
    return { text: 'done' };
  });
  const job = await service.send(input);
  assert.equal((await service.wait(job.jobId, 5000)).job.state, 'completed');
  const events = (await readFile(join(root, 'jobs', `${job.jobId}.jsonl`), 'utf8')).trimEnd().split('\n').flatMap(line => JSON.parse(line).events);
  assert.deepEqual(events.filter(e => e.kind === 'message.delta').map(e => e.payload.text), Array.from({ length: 50 }, (_, i) => [`${i}:first`, `${i}:microtask`]).flat());
});

test('private-only input does not create a delivery gap', async t => {
  const { service, input } = await fixture(t, async (_, { onEvents }) => {
    await onEvents([{ type: 'text_delta', stream: 'thought', tag: 'agent_thought_chunk', text: 'PRIVATE' }, { type: 'unknownraw', text: 'PRIVATE' }]);
    return { text: 'short public answer' };
  });
  const job = await service.send(input);
  assert.equal((await service.wait(job.jobId, 5000)).job.observationGap, undefined);
  assert.equal((await service.events({ jobId: job.jobId })).gap, false);
});

test('cancel from another service gets the disk lock during a batch flood', async t => {
  let batches = 0;
  const { root, service, input } = await fixture(t, async (_, { onEvents, signal }) => {
    while (!signal.aborted && batches < 500) { await onEvents(Array.from({ length: 128 }, () => text('public'))); batches++; }
    return signal.aborted ? { status: 'cancelled', cancellationConfirmed: true } : { text: 'done' };
  });
  const observer = createCollaborationService({ root, execute: () => assert.fail('observer never executes') });
  t.after(() => observer.close());
  const job = await service.send(input);
  while (batches < 2) await sleep(5);
  const start = Date.now();
  const running = await observer.status(job.jobId);
  await observer.cancel(job.jobId, running.version);
  assert.equal((await service.wait(job.jobId, 5000)).job.state, 'cancelled');
  assert.ok(Date.now() - start < 2500);
  assert.ok(batches < 500);
});

test('real event journal failure aborts and cannot become successful after restoration', async t => {
  let jobId, aborted = false;
  const { root, service, input } = await fixture(t, async (_, { onEvents, signal }) => {
    await onEvents([text('before failure')]);
    const journal = join(root, 'jobs', `${jobId}.jsonl`);
    const saved = await readFile(journal);
    await unlink(journal);
    try { await assert.rejects(onEvents([text('not persisted')])); aborted = signal.aborted; }
    finally { await writeFile(journal, saved); }
    return { text: 'must not become completed' };
  });
  const job = await service.send(input); jobId = job.jobId;
  // Avoid status polling during the deliberate missing-file interval.
  await sleep(250);
  assert.equal((await service.wait(job.jobId, 5000)).job.state, 'unknown');
  assert.equal(aborted, true);
});

test('event count and byte limits trim inside batches and preserve final result', async t => {
  for (const byteLimit of [false, true]) {
    const { root, service, input } = await fixture(t, async (_, { onEvents }) => {
      const batchSize = byteLimit ? 16 : 256;
      // Distinct tools cannot be compacted. Exercise the real hard count cap,
      // not a burst of adjacent deltas which now fits losslessly in fewer rows.
      for (let n = 0; n < (byteLimit ? 700 : 21000); n += batchSize) await onEvents(Array.from({ length: batchSize }, (_,i) => byteLimit ? text('x'.repeat(65536)) : {type:'tool_call',toolCallId:`t-${n+i}`,status:'in_progress'}));
      return { text: 'separate final' };
    });
    const job = await service.send(input);
    assert.equal((await service.wait(job.jobId, 30000)).job.state, 'completed');
    const bytes = await readFile(join(root, 'jobs', `${job.jobId}.jsonl`));
    const events = bytes.toString().trimEnd().split('\n').flatMap(line => JSON.parse(line).events);
    assert.equal(events.filter(e => e.kind === 'observation.gap' && /Event limit/.test(e.payload.reason)).length, 1);
    if (!byteLimit) assert.equal(events.filter(e => e.kind === 'tool.started').length,19997);
    else assert.ok(events.filter(e => e.kind === 'message.delta').length <= 19997);
    assert.ok(bytes.length < 32 * 1024 * 1024 + 70000);
    assert.deepEqual(events.map(e => e.seq), Array.from({ length: events.length }, (_, i) => i + 1));
    assert.equal((await service.result(job.jobId)).result.answer, 'separate final');
  }
});

test('only adjacent identical in-progress tool updates compact; sequence, boundaries and counts survive paging',async t=>{
  const tool=(id,status='in_progress',kind='read')=>({type:'tool_call',tag:'tool_call_update',toolCallId:id,status,kind});
  const {root,service,input}=await fixture(t,async(_, {onEvents})=>{
    await onEvents(Array.from({length:256},()=>tool('a')));
    await onEvents([tool('a'),tool('a'),text('x'),tool('a'),tool('b'),tool('b','pending'),tool('b','pending','edit'),tool('b','completed'),tool('b','completed'),tool('b','failed')]);
    return {text:'final'};
  });
  const job=await service.send(input);
  assert.equal((await service.wait(job.jobId,5000)).job.state,'completed');
  const reader=createCollaborationReader({root});
  const page=await reader.events({jobId:job.jobId,afterSeq:3,limit:2});
  assert.deepEqual(page.events.map(e=>[e.seq,e.payload.updateCount]),[[4,256],[5,2]]);
  assert.equal(page.nextSeq,5);assert.equal(page.hasMore,true);assert.equal(page.gap,false);
  const next=await service.events({jobId:job.jobId,afterSeq:page.nextSeq,limit:12});
  assert.deepEqual(next.events.map(e=>e.kind),['message.delta','tool.updated','tool.updated','tool.updated','tool.updated','tool.completed','tool.completed','tool.failed','job.completed','message.completed']);
  assert.ok(next.events.every(e=>e.payload.updateCount===undefined));
  assert.equal(next.hasMore,false);
});

test('long mixed stream keeps late text and terminal records after a >1s acknowledgement delay',async t=>{
  const sourceCount=25000, rows=[], expected=[];
  let pushes=0, active=0, maxActive=0, release, waitForPage;
  const resumed=new Promise(r=>{release=r;});
  const {root,service,input}=await fixture(t,async(input,{onEvents,signal})=>{
    const events=(async function*(){
      // Exercise both a real in-flight batch over the old 1s deadline and
      // pressure above 20k events, with production-size per-character deltas.
      for(let n=0;n<sourceCount;n++){
        if(n===512)await resumed;
        if(n && n%512===0)await new Promise(r=>{waitForPage=r; if(pushes>=n-256)r();});
        if(n<8000)yield {type:'tool_call',tag:'tool_call_update',kind:'read',toolCallId:`read-${Math.floor(n/100)}`,status:'in_progress'};
        else {const s=`${n%10}文`;expected.push(s);yield text(s);}
      }
    })();
    return sharedSend({...input,signal,argv:['fixture'],record:{schema:'acpx.session.v1',acpxRecordId:'test-record',acpSessionId:'test-native',name:input.session,cwd:root},
      onEvents:async batch=>{
        active++;maxActive=Math.max(active,maxActive);
        try{
          if(pushes===0)await sleep(1150);
          await onEvents(batch);
          pushes+=batch.length;
          if(pushes>=512)release();
          waitForPage?.();waitForPage=undefined;
        }finally{active--;}
      }},runtime(root,{events,producing:Promise.resolve()}));
  });
  const started=performance.now(),job=await service.send(input);
  const final=(await service.wait(job.jobId,30000)).job;
  assert.equal(final.state,'completed');assert.equal(maxActive,1);assert.equal(pushes,sourceCount+1);
  const reader=createCollaborationReader({root});let afterSeq=0;
  for(;;){const page=await reader.events({jobId:job.jobId,afterSeq,limit:500});rows.push(...page.events);assert.equal(page.gap,false);if(!page.hasMore)break;assert.ok(page.nextSeq>afterSeq);afterSeq=page.nextSeq;}
  const answer=expected.join('');
  assert.equal(rows.filter(e=>e.kind==='message.delta').map(e=>e.payload.text).join(''),answer);
  assert.equal(rows.filter(e=>e.kind==='tool.updated').reduce((sum,e)=>sum+(e.payload.updateCount??1),0),8000);
  assert.equal((await reader.result(job.jobId)).result.answer,answer);
  assert.equal(rows.at(-1).payload.text,answer);assert.equal(rows.at(-2).kind,'job.completed');
  assert.equal(rows.length<20000,true);assert.ok(rows.every((e,i)=>e.seq===i+1));
  t.diagnostic(JSON.stringify({sourceCount,stored:rows.length,chars:answer.length,slowAckMs:1150,elapsedMs:Math.round(performance.now()-started)}));
});

test('sink timeout does not let terminal persistence overtake an in-flight durable batch', async t => {
  let delayed = false;
  const { root, service, input } = await fixture(t, async (input, { onEvents }) => {
    const source = pushSource(20, 20);
    return sharedSend({ ...input, argv: ['fixture'], record: { schema: 'acpx.session.v1', acpxRecordId: 'test-record', acpSessionId: 'test-native', name: input.session, cwd: root },
      onEvents: async events => {
        if (!delayed) {
          delayed = true;
          // Hold the real store lock after execution began, then release it. The
          // sink times out but the core must await its already-started batch.
          await writeFile(join(root, 'transaction.lock'), 'test-owned-lock', { flag: 'wx' });
          setTimeout(() => { unlink(join(root, 'transaction.lock')).catch(() => {}); }, 80);
        }
        await onEvents(events);
      },
    }, { ...runtime(root, source), sinkTimeoutMs: 10 });
  });
  const job = await service.send(input);
  assert.equal((await service.wait(job.jobId, 5000)).job.state, 'completed');
  const records = (await readFile(join(root, 'jobs', `${job.jobId}.jsonl`), 'utf8')).trimEnd().split('\n').map(JSON.parse);
  const events = records.flatMap(r => r.events);
  const terminalIndex = events.findIndex(e => e.kind === 'job.completed');
  assert.ok(terminalIndex > events.findIndex(e => e.kind === 'message.delta'));
  assert.ok(!events.slice(terminalIndex).some(e => e.kind === 'message.delta'));
  assert.equal((await service.result(job.jobId)).result.eventGap.code, 'EVENT_SINK_TIMEOUT');
});
