import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceHistory, columnCapacity, createBoard, watchBoard } from './board.mjs';
import { conversationResult, messageIdentity } from './surface.mjs';
import { messages } from './history.mjs';

const job = (id, day, state = 'running') => ({
  jobId:id, state, session:'same', cwd:'D:/test', sourceBackend:'antigravity', backend:'codex',
  createdAt:'2026-12-'+String(day).padStart(2,'0')+'T12:00:00Z'
});
const jobs = [job('a',3),job('b',2),job('c',1)];
const message = (seq, role, text, messageId, kind='message.completed') =>
  ({jobId:'a', visibility:'public',seq,kind,actor:{role},messageId,payload:{text}});
const page = (nextSeq,events=[],hasMore=false) => ({nextSeq,events,hasMore});

function clock() {
  let ms=0, index=0;
  const queue=new Map();
  return {
    performance:{now:()=>ms},
    setTimeout(fn,delay){queue.set(++index,{fn,delay});return index},
    clearTimeout(id){queue.delete(id)},
    pending:()=>queue.size,
    async run(){
      assert.equal(queue.size,1);
      const [[id,{fn,delay}]]=queue;
      queue.delete(id);
      ms+=delay;
      await fn();
    }
  };
}

test('routes follow the job, bubbles follow the message, only the explicit answer can be a result',()=>{
  const outgoing=message(1,'user','prompt','a:prompt');
  outgoing.actor.backend='client';
  const reply=message(2,'assistant','progress','a:intermediate');
  const answer=message(3,'assistant','final','a:answer');
  assert.deepEqual(messageIdentity(jobs[0],outgoing),{sent:true,name:'Antigravity'});
  assert.deepEqual(messageIdentity(jobs[0],reply),{sent:false,name:'Codex'});
  assert.equal(messageIdentity({...jobs[0],sourceBackend:'codex'},outgoing).name,'Codex');
  assert.equal(messageIdentity({...jobs[0],backend:'dsh'},reply).name,'DSH');
  const done=job('a',3,'completed');
  assert.deepEqual(conversationResult(done,messages([outgoing,reply])),[]);
  assert.deepEqual(conversationResult(jobs[0],messages([answer])),[]);
  assert.deepEqual(conversationResult(done,messages([outgoing,reply,answer])).map(r=>r.text),['final']);
  assert.deepEqual(messages([message(1,'assistant','x','bad','message.private')]),[]);
});

test('responsive slots honor host selection, pins, focus and only the visible capacity',()=>{
  const b=createBoard();
  assert.deepEqual([389,720,1024].map(columnCapacity),[1,2,3]);
  b.updateCatalog({jobs});
  assert.equal(b.state.slots.length,1);
  b.state.capacity=3;b.updateCatalog({jobs});
  assert.deepEqual(b.visible(),['a','b','c']);
  b.state.capacity=1;b.host('c');b.updateCatalog({jobs});
  assert.deepEqual(b.visible(),['c']);
  b.intent('c','fixed');b.host('b');b.updateCatalog({jobs});
  assert.deepEqual(b.visible(),['c']);
  assert.equal(b.state.pendingHost,'b');
  b.intent('c','auto');b.updateCatalog({jobs});
  assert.deepEqual(b.visible(),['b']);
  b.state.capacity=3;b.updateCatalog({jobs});
  assert.equal(new Set(b.visible()).size,3);
  b.state.focus='a';assert.deepEqual(b.visible(),['a']);
  b.state.focus='';b.state.overview=true;b.state.query='b';
  b.state.selected='c';b.state.filter='complete';
  assert.deepEqual(b.visible(),[]);
});

test('hidden automatic slots do not block follow, and reading protects against replacement',()=>{
  const b=createBoard();
  b.state.capacity=3;b.updateCatalog({jobs});
  assert.ok(b.choose('c',0));
  b.state.capacity=1;
  const snapshot={jobs:[jobs[0],jobs[1],job('c',1,'completed')]};
  b.updateCatalog(snapshot);
  b.intent('c','auto');
  assert.deepEqual(b.visible(),['a']);
  b.intent('a','reading');
  b.updateCatalog({jobs:[job('d',4),job('a',3,'completed')]});
  assert.deepEqual(b.visible(),['a']);
  b.intent('a','auto');
  assert.deepEqual(b.visible(),['d']);
});

test('unpinning a paused column only restores automatic selection after resume',()=>{
  const b=createBoard();
  const x=job('x',1), snapshot={jobs:[job('y',2),x]};
  b.updateCatalog({jobs:[x]});
  b.intent('x','fixed');
  b.pane('x').paused=true;
  b.updateCatalog(snapshot);
  b.intent('x','auto');
  assert.deepEqual(b.visible(),['x']);
  assert.equal(b.state.slots[0].mode,'auto');
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['x']);
  b.pane('x').paused=false;
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['y']);
});

test('an old unknown session yields to live work without clearing its warning or moving a pin',()=>{
  const b=createBoard();b.state.capacity=3;
  const turn=(id,day,state)=>({...job(id,day,state),transport:'acp',channelId:id});
  const old={...turn('old',1,'unknown'),observationGap:true};
  const list=[turn('a',4),turn('b',3),old];
  b.updateCatalog({jobs:list});
  b.intent('a','fixed');
  const snapshot={jobs:[turn('failed',6,'failed'),turn('c',5,'accepted'),...list]};
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['a','b','c']);
  assert.deepEqual(b.filtered('','attention').map(j=>j.jobId),['failed','old']);
  assert.deepEqual(b.filtered('','active').map(j=>j.jobId),['c','a','b']);
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['a','b','c']);
});

test('auto slots show the latest live sessions with stable positions as capacity fills and overflows',()=>{
  const b=createBoard();b.state.capacity=3;
  const failed=job('failed',7,'failed');
  const a={...job('a',1),observationGap:true}, b1=job('b',2), c=job('c',3,'cancelling');
  b.updateCatalog({jobs:[a]});
  b.updateCatalog({jobs:[c,b1,a]});
  assert.deepEqual(b.visible(),['a','c','b']);
  const list=[failed,job('e',5,'accepted'),job('d',4),c,b1,a];
  b.updateCatalog({jobs:list});
  assert.deepEqual(b.visible(),['e','c','d']);
  b.updateCatalog({jobs:list});
  assert.deepEqual(b.visible(),['e','c','d']);
  const fresh=createBoard();fresh.state.capacity=3;
  fresh.updateCatalog({jobs:list});
  assert.deepEqual(fresh.visible(),['e','d','c']);
  const ended={jobs:[failed,job('e',5,'failed'),...list.slice(2)]};
  b.updateCatalog(ended);
  assert.deepEqual(b.visible(),['b','c','d']);
  b.updateCatalog(ended);
  assert.deepEqual(b.visible(),['b','c','d']);
});

test('a new turn stays in its column when another session arrives in the same snapshot',()=>{
  const b=createBoard();b.state.capacity=3;
  const turn=(channelId,day,state)=>({...job(channelId+day,day,state),channelId,transport:'acp'});
  const y=turn('y',3), x=turn('x',2);
  b.updateCatalog({jobs:[y,x,turn('a',1)]});
  assert.deepEqual(b.visible(),['y3','x2','a1']);
  const snapshot={jobs:[turn('z',5),turn('a',4),y,x,turn('a',1,'completed')]};
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['y3','z5','a4']);
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['y3','z5','a4']);
  b.updateCatalog({jobs:[turn('q',7),turn('p',6),...snapshot.jobs]});
  assert.deepEqual(b.visible(),['q7','z5','p6']);
});

test('opening an already visible task follows the same arrival boundary as opening it cold',()=>{
  const a=job('a',1), done=job('done',2,'completed');
  const ended={jobs:[done,{...a,state:'completed'}]};
  for(const warm of [false,true]){
    const b=createBoard();
    if(warm)b.updateCatalog({jobs:[done,a]});
    b.host('a');
    b.updateCatalog({jobs:[done,a]});
    b.updateCatalog(ended);
    assert.deepEqual(b.visible(),['a']);
    b.updateCatalog({jobs:[job('fresh',3),...ended.jobs]});
    assert.deepEqual(b.visible(),['fresh']);
  }
});

test('opening the visible task preserves pins, reading and pause protection',()=>{
  for(const protection of ['fixed','reading','paused']){
    const b=createBoard();
    b.updateCatalog({jobs});
    if(protection==='paused')b.pane('a').paused=true;
    else b.intent('a',protection);
    b.host('a');
    b.updateCatalog({jobs:[job('fresh',4),...jobs]});
    assert.deepEqual(b.visible(),['a']);
    if(protection==='fixed')assert.equal(b.state.slots[0].mode,'fixed');
    if(protection==='reading')assert.equal(b.state.slots[0].suspended,true);
  }
});

test('a historical link waits for new arrivals even when older active work could fill the slot',()=>{
  const b=createBoard();
  const historical=job('history',2,'unknown');
  const list=[job('done',4,'completed'),job('running',3),historical,job('older',1)];
  b.host('history');
  b.updateCatalog({jobs:list});
  b.updateCatalog({jobs:list});
  assert.deepEqual(b.visible(),['history']);
  b.updateCatalog({jobs:[job('next',5),...list]});
  assert.deepEqual(b.visible(),['next']);
});

test('new live jobs respect protected slots and project and route boundaries',()=>{
  const b=createBoard();b.state.capacity=3;
  b.updateCatalog({jobs});
  b.intent('a','fixed');b.intent('b','reading');b.pane('c').paused=true;
  const arrivals=[{...job('other',7),cwd:'D:/other'},{...job('reverse',6),sourceBackend:'codex',backend:'antigravity'},job('d',5)];
  const snapshot={jobs:[...arrivals,...jobs]};
  b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['a','b','c']);
  b.pane('c').paused=false;b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['a','b','d']);
  b.intent('b','auto');b.updateCatalog(snapshot);
  assert.deepEqual(b.visible(),['a','b','d']);
});

test('only verified passages survive completion, clipped history and corrections',()=>{
  const delta=(seq,text)=>message(seq,'assistant',text,undefined,'message.delta');
  const stream=[delta(1,'prefix'),delta(2,'one'),delta(7,'two'),delta(9,'three')];
  const calls=[{jobId:'a',kind:'tool.started',seq:5,visibility:'public',toolCallId:'x',payload:{toolKind:'read'}},
    {jobId:'a',kind:'tool.completed',seq:8,visibility:'public',toolCallId:'x',payload:{}}];
  const answer=text=>message(10,'assistant',text,'a:answer');
  assert.deepEqual(messages(stream,calls)[0].breaks.map(b=>[b.offset,b.count]),[[9,1],[12,0]]);
  assert.deepEqual(messages(stream,[])[0].breaks.map(b=>[b.offset,b.count]),[[9,0],[12,0]]);
  const tail=answer('twothree');tail.payload.truncated=true;
  assert.deepEqual(messages([...stream,tail],calls)[0].breaks.map(b=>b.offset),[3]);
  const different=messages([...stream,answer('different answer')],calls);
  assert.equal(different.length,1);
  assert.equal(different[0].text,'different answer');
  assert.equal(different[0].breaks,undefined);
  const correction=message(11,'assistant','corrected','a:answer','message.corrected');
  assert.equal(messages([...stream,answer('prefixonetwothree'),correction],calls)[0].breaks,undefined);
});

test('one MCP page stream retains the prompt beyond 500 tools and preserves a reported gap on reset',async()=>{
  const p=createBoard().pane('a'), signal=new AbortController().signal;
  const api={events: async ({afterSeq})=>({
    ...page(afterSeq+50,Array.from({length:50},(_,i)=>{
      const seq=afterSeq+i+1;
      return seq===1?message(1,'user','hello','a:prompt'):{seq,kind:'tool.started',jobId:'a',visibility:'public'};
    }),true), gap:afterSeq===0
  })};
  for(let i=0;i<12;i++)await advanceHistory(api,p,signal);
  assert.equal(p.conversation.events[0].payload.text,'hello');
  assert.equal(p.activity.events.length,500);
  assert.equal(p.activity.clipped,true);
  assert.equal(p.conversation.cursor,600);
  await advanceHistory({events:async()=>({...page(0),reset:true})},p,signal);
  assert.equal(p.conversation.events.length,0);
  assert.equal(p.activity.cursor,0);
  assert.equal(p.gap,true);
});

test('DSH cursors advance independently and never display a changed snapshot as an append',async()=>{
  const p=createBoard().pane('a'), signal=new AbortController().signal;
  const calls=[];
  let version=1;
  const api={
    conversation:async({afterSeq})=>{
      calls.push(afterSeq);
      return {...page(4,afterSeq?[]:[message(4,'user','v'+version,'prompt')]),snapshotVersion:version};
    },
    events:async()=>page(2)
  };
  await advanceHistory(api,p,signal);
  p.mode='activity';await advanceHistory(api,p,signal);
  version++;p.mode='conversation';await advanceHistory(api,p,signal);
  assert.deepEqual(calls,[0,4,0]);
  assert.equal(p.conversation.events[0].payload.text,'v2');
  assert.equal(p.activity.cursor,2);
  for(const invalid of [{visibility:'private'},{jobId:'b'}]){
    await assert.rejects(advanceHistory({events:async()=>page(5,[{...message(5,'user','private'),...invalid}])},p,signal),{code:'monitor/invalid-page'});
  }
});

test('only the live ACP chat cursor speeds up during bursts, then settles without rereading the catalog',async()=>{
  const b=createBoard(), timers=clock(), calls=[];
  b.state.capacity=2;
  const jobs=[{...job('a',3),transport:'acp'},{...job('b',2,'completed'),transport:'acp'}];
  const controls=watchBoard(b,{
    list:()=>{calls.push('list');return {jobs}},
    events:({jobId,afterSeq})=>{
      calls.push(jobId);
      return jobId==='a' && !afterSeq ? page(1,[message(1,'assistant','some','m','message.delta')]) : page(afterSeq);
    }
  },()=>{},timers);
  controls.visible(true);
  await timers.run();await timers.run();
  assert.equal(timers.performance.now(),150);
  await timers.run();assert.equal(timers.performance.now(),500);
  assert.deepEqual(calls,['list','a','b','a','a']);
  b.pane('a').paused=true;
  await timers.run();await timers.run();
  assert.equal(timers.performance.now(),1000);
  assert.deepEqual(calls.slice(5),['list','b']);
  controls.dispose();
});

for (const deny of [false,true]) test('a slow catalog does not block live deltas or resurrect revoked jobs, deny='+deny,async()=>{
  const b=createBoard(), timers=clock(), stalled=Promise.withResolvers();
  const snapshot={jobs:[{...job('a',3),transport:'acp'}]};
  let lists=0, reads=0;
  const w=watchBoard(b,{
    list:()=>++lists===2?stalled.promise:snapshot,
    events:({afterSeq})=>{
      assert.equal(afterSeq,reads++);
      if(deny && lists===2)throw Object.assign(new Error(),{code:'JOB_NOT_FOUND'});
      return page(reads,[message(reads,'assistant','a','m','message.delta')]);
    }
  },()=>{},timers);
  w.visible(true);
  for(let i=0;i<7;i++)await timers.run();
  const blocked=timers.run();
  assert.equal(timers.performance.now(),1000);
  await timers.run();
  assert.equal(timers.performance.now(),1050);
  assert.equal(reads,8);
  if(!deny){
    for(let i=0;i<20;i++)await timers.run();
    assert.equal(b.pane('a').conversation.cursor,28);
  }
  assert.equal(lists,2);
  stalled.resolve(snapshot);await blocked;
  assert.deepEqual(b.visible(),deny?[]:['a']);
  w.visible(false);assert.equal(timers.pending(),0);
  w.dispose();
});

test('catch-up skips idle peers but never starves the catalog, pause is local and hidden means no timer',async()=>{
  const b=createBoard(), timers=clock();
  b.state.capacity=2;
  const reads={list:0,a:0,b:0,c:0};
  const controls=watchBoard(b,{
    list:async()=>{reads.list++;return {jobs}},
    events:async({jobId,afterSeq})=>{reads[jobId]++;return page(afterSeq+1,[],jobId==='a')}
  },()=>{},timers);
  controls.visible(true);
  for(let i=0;i<21;i++)await timers.run();
  assert.deepEqual(reads,{list:2,a:21,b:2,c:0});
  b.pane('a').paused=true;controls.invalidate();await timers.run();
  assert.equal(reads.a,21);assert.equal(reads.b,3);
  controls.visible(false);assert.equal(timers.pending(),0);
  controls.visible(true);await timers.run();assert.equal(reads.list,3);
  controls.dispose();assert.equal(timers.pending(),0);
});

test('manual paging starts at the frozen window and repeated clicks do not skip a page',async()=>{
  const b=createBoard(), timers=clock(), cursors=[];
  const controls=watchBoard(b,{
    list:async()=>({jobs}),
    events:async({afterSeq})=>{cursors.push(afterSeq);return page(afterSeq+1,[],true)}
  },()=>{},timers);
  controls.visible(true);await timers.run();
  const p=b.pane('a'), frozen={conversation:p.conversation,activity:p.activity};
  await timers.run();await timers.run();
  controls.page('a','next',frozen);
  controls.page('a','restart',frozen);
  await timers.run();
  assert.deepEqual(cursors,[0,1,2,1]);
  assert.equal(p.activity.cursor,2);
  assert.equal(controls.paging('a'),false);
  controls.page('a','restart',frozen);await timers.run();
  assert.equal(p.activity.cursor,1);
  controls.dispose();
});

test('a late response after selection change cannot populate the new pane or revive a disposed timer',async()=>{
  const b=createBoard(),timers=clock();
  const slow=Promise.withResolvers(), started=Promise.withResolvers();
  const controls=watchBoard(b,{
    list:async()=>({jobs}),
    events:async({jobId})=>{if(jobId==='b')return page(7);started.resolve();return slow.promise}
  },()=>{},timers);
  controls.visible(true);
  const tick=timers.run();await started.promise;
  const old=b.pane('a');
  b.choose('b',0);controls.invalidate();
  slow.resolve(page(1,[message(1,'user','old')]));
  await tick;await timers.run();
  assert.equal(old.conversation.loaded,false);
  assert.equal(b.pane('b').conversation.cursor,7);
  controls.dispose();
  assert.equal(timers.pending(),0);
});

test('a complete directory evicts revoked jobs and partial pages preserve scope',()=>{
  const b=createBoard();
  b.updateCatalog({jobs});
  b.intent('a','fixed');b.state.focus='a';
  b.updateCatalog({jobs:jobs.slice(1),partial:true});
  assert.deepEqual(b.visible(),['a']);
  b.updateCatalog({jobs:jobs.slice(1),hasMore:true});
  assert.deepEqual(b.visible(),['a']);
  b.updateCatalog({jobs:jobs.slice(1)});
  assert.deepEqual(b.visible(),['b']);
  assert.equal(b.panes.has('a'),false);
  b.updateCatalog({jobs:[]});
  assert.deepEqual(b.visible(),[]);
});

test('an explicit title selection can be changed again, while the pin button locks a slot',()=>{
  const b=createBoard();b.updateCatalog({jobs});
  assert.equal(b.choose('b',0),true);
  assert.equal(b.choose('c',0),true);
  b.updateCatalog({jobs});
  assert.deepEqual(b.visible(),['c']);
  assert.equal(b.state.slots[0].mode,'auto');
  b.intent('c','fixed');
  assert.equal(b.choose('a',0),false);
  assert.deepEqual(b.visible(),['c']);
  b.intent('c','auto');
  assert.equal(b.choose('a',0),true);
});

test('a saved DSH result needs no conversation catch-up',async()=>{
  const b=createBoard(), timers=clock(), done=job('a',3,'completed');
  b.updateCatalog({jobs:[done]});b.pane('a').mode='result';
  let reads=0;
  const controls=watchBoard(b,{
    list:async()=>({jobs:[done]}),result:()=>{},conversation:async()=>{reads++;return page(0)}
  },()=>{},timers);
  controls.visible(true);await timers.run();
  assert.equal(reads,0);
  controls.dispose();
});

test('a stalled column does not delay the catalog, healthy peers or their next polls',async()=>{
  const b=createBoard(), timers=clock(), stalled=Promise.withResolvers(), ready=Promise.withResolvers();
  b.state.capacity=3;
  const calls={list:0,a:0,b:0,c:0};
  const w=watchBoard(b,{
    list:()=>{calls.list++;return {jobs}},
    events:({jobId,afterSeq})=>{
      calls[jobId]++;
      if(jobId==='a')return stalled.promise;
      return page(afterSeq+1);
    }
  },()=>{if(b.panes.get('c')?.conversation.loaded)ready.resolve()},timers);
  w.visible(true);
  const first=timers.run();
  await ready.promise;
  await timers.run();await timers.run();
  assert.deepEqual(calls,{list:3,a:1,b:3,c:3});
  stalled.reject(new Error('timeout'));
  await first;
  assert.equal(b.pane('a').conversation.error,true);
  assert.equal(b.pane('c').conversation.cursor,3);
  w.dispose();
});

test('an unavailable page retains a reading window, explicit denial evicts it even on partial listings',async()=>{
  const b=createBoard(), timers=clock();
  let failure;
  const w=watchBoard(b,{
    list:()=>failure?{jobs:jobs.slice(1),partial:true,hasMore:true}:{jobs},
    events:({jobId})=>{
      if(failure)throw Object.assign(new Error(),{code:failure});
      return page(1,[message(1,'user','authorized')]);
    }
  },()=>{},timers);
  w.visible(true);await timers.run();
  b.intent('a','fixed');
  failure='MONITOR_UNAVAILABLE';await timers.run();
  assert.equal(b.pane('a').conversation.events[0].payload.text,'authorized');
  failure='JOB_NOT_FOUND';await timers.run();
  assert.equal(b.panes.has('a'),false);
  assert.equal(b.visible().includes('a'),false);
  assert.equal(b.state.denied,true);
  w.dispose();
});

test('a paused task is reauthorized outside the first page without fetching history',async()=>{
  const b=createBoard(), timers=clock();
  let denied=false,reads=0,checks=0;
  const w=watchBoard(b,{
    list:()=>denied?{jobs:[],partial:true}:{jobs},
    lookup:async id=>{checks++;assert.equal(id,'a');throw Object.assign(new Error(),{code:'JOB_NOT_FOUND'})},
    events:()=>{reads++;return page(1,[message(1,'user','shown')])}
  },()=>{},timers);
  w.visible(true);await timers.run();
  b.pane('a').paused=true;denied=true;await timers.run();
  assert.equal(reads,1);assert.equal(checks,1);
  assert.equal(b.panes.size,0);assert.deepEqual(b.visible(),[]);
  w.dispose();
});

test('a requested, authorized job outside the first page opens by exact ID',async()=>{
  const b=createBoard(), timers=clock(), read=[];
  b.host('old');
  const w=watchBoard(b,{
    list:()=>({jobs,hasMore:true}),
    lookup:async id=>job(id,1),
    events:({jobId})=>{read.push(jobId);return page(0)}
  },()=>{},timers);
  w.visible(true);await timers.run();
  assert.deepEqual(read,['old']);assert.deepEqual(b.visible(),['old']);
  await timers.run();
  assert.deepEqual(read,['old','old']);
  w.dispose();
});

test('a later opener supersedes a pending authorized job lookup',async()=>{
  const b=createBoard(), timers=clock(), routed=[];
  let finish,started;
  const lookingUp=new Promise(resolve=>{started=resolve});
  const w=watchBoard(b,{
    list:()=>({jobs}),
    lookup:()=>new Promise(r=>{finish=r;started()}),
    events:()=>page(0)
  },()=>{},timers,j=>routed.push(j.jobId));
  w.visible(true);w.select('old');
  const pending=timers.run();
  await lookingUp;
  w.select('b');
  await timers.run();
  finish(job('old',1));
  await pending;
  assert.deepEqual(routed,['b']);
  assert.deepEqual(b.visible(),['b']);
  w.dispose();
});

test('a paused or scrolled overview remains on its displayed job when status leaves the filter',()=>{
  for(const protection of ['paused','reading','manual']){
    const b=createBoard();
    b.updateCatalog({jobs});
    b.state.overview=true;b.state.filter='active';
    b.pane('a')[protection]=true;
    b.updateCatalog({jobs:[job('a',3,'completed'),...jobs.slice(1)]});
    assert.equal(b.filtered()[0].jobId,'b');
    assert.deepEqual(b.visible(),['a']);
    b.state.retained='';
    assert.deepEqual(b.visible(),['b']);
  }
});

test('a hidden pinned task keeps its lock when moved to the visible column',()=>{
  const b=createBoard();
  b.state.capacity=3;b.updateCatalog({jobs});b.intent('c','fixed');
  b.state.capacity=1;b.choose('c',0);
  assert.equal(b.state.slots[0].mode,'fixed');
  assert.equal(b.choose('a',0),false);
});

test('full owner denial clears all panes and waits for the next interval',async()=>{
  const b=createBoard(),timers=clock();
  b.state.capacity=3;
  let allow=true;
  const w=watchBoard(b,{
    list:()=>{if(!allow)throw Object.assign(new Error(),{code:'monitor/forbidden'});return {jobs}},
    events:()=>page(0)
  },()=>{},timers);
  w.visible(true);await timers.run();
  allow=false;await timers.run();await timers.run();
  assert.equal(b.panes.size,0);assert.equal(b.state.jobs.length,0);
  assert.ok(timers.performance.now()>1000);
  w.dispose();
});
test('read status filters individual turns before session grouping and never hides checks',()=>{
  const read=new Set(['new']);
  const board=createBoard(j=>read.has(j.jobId));
  const newer={...job('new',3,'failed'),transport:'acp',channelId:'channel',
    observationDetails:{schemaVersion:1,workspaceHealth:{status:'runtime-error'}}};
  const older={...job('old',2,'unknown'),transport:'acp',channelId:'channel'};
  board.updateCatalog({jobs:[newer,older]});
  assert.deepEqual(board.filtered('','attention'),[older]);
  assert.deepEqual(board.filtered('','read'),[newer]);
  assert.deepEqual(board.filtered('','faults'),[newer]);
  assert.deepEqual(board.filtered('','all'),[newer]);
  read.add('old');
  assert.deepEqual(board.filtered('','attention'),[]);
  const next={...newer,jobId:'next'};
  board.updateCatalog({jobs:[next,newer,older]});
  assert.deepEqual(board.filtered('','attention'),[next]);
});

test('session grouping keeps separate channels, sources, workspaces and old-ID deep links',()=>{
  const b=createBoard();b.state.capacity=3;
  const latest={...job('new',5,'completed'),channelId:'channel-a',transport:'acp'};
  const older={...latest,jobId:'old',state:'failed',createdAt:job('old',1).createdAt};
  const list=[latest, {...latest,jobId:'other',channelId:'channel-b'},
    {...latest,jobId:'sender',sourceBackend:'dsh'},{...latest,jobId:'path',cwd:'D:/other'},older];
  b.updateCatalog({jobs:list});
  assert.deepEqual(b.visible(),['new','other','sender']);
  assert.equal(b.filtered().length,4);
  assert.deepEqual(b.filtered('old').map(j=>j.jobId),['old']);
  assert.deepEqual(b.filtered('','attention'),[older]);
  b.host('old');b.updateCatalog({jobs:list});
  assert.deepEqual(b.visible(),['old','other','sender']);
  assert.equal(b.choose('new'),true);
  assert.deepEqual(b.visible(),['new','other','sender']);
});

test('a refreshed overview stays in the selected session when two new turns arrive',()=>{
  const b=createBoard();
  const turn=(channelId,day)=>({...job('r'+day,day,'completed'),channelId,transport:'acp'});
  const list=[turn('B',8),turn('A',7)];
  b.updateCatalog({jobs:list});
  b.state.overview=true;
  b.state.selected='r7';
  b.updateCatalog({jobs:[turn('B',10),turn('A',9),...list]});
  assert.deepEqual(b.visible(),['r9']);
});

test('late listing and messages cannot repopulate another project',async()=>{
  const b=createBoard(), timers=clock();
  let finishList,finishEvents;
  const w=watchBoard(b,{
    list:({cwd})=>cwd==='/a'?new Promise(r=>{finishList=r}):{jobs:[{...job(cwd,2),cwd}]},
    events:({jobId})=>jobId==='/b'?new Promise(r=>{finishEvents=r}):page(0),
  },()=>{},timers);
  w.visible(true);
  w.setProject('/a');const a=timers.run();
  w.setProject('/b');const pending=timers.run();
  await Promise.resolve();
  w.setProject('/c');await timers.run();
  finishList({jobs:[job('late',3)]});
  finishEvents(page(1,[message(1,'user','stale')]));
  await Promise.all([a,pending]);
  assert.deepEqual(b.visible(),['/c']);
  assert.deepEqual([...b.panes.keys()],['/c']);
  w.dispose();
});
