import test from 'node:test';
import assert from 'node:assert/strict';
import { mountMonitor } from './surface.mjs';
import { decodeToolResult, startMonitor } from './mcp.mjs';
import { readAPI } from '../../plugins/collaboration-monitor/worker-api.mjs';

// Exercise the actual view controller, including disposal and asynchronous
// page changes, without a browser, a real journal, or a connected MCP host.
function mount(t, api, start) {
  let tick, ms=0;
  const win = {
    matchMedia:()=>({matches:false,addEventListener(){}}),
    ResizeObserver:class {
      constructor(notify){this.notify=notify}
      observe(el){el.resized=this.notify}
      disconnect(){}
    },
    setTimeout(fn,delay){tick=()=>{ms+=delay;return fn()};return 1},
    clearTimeout(){tick=null}, performance:{now:()=>ms}
  };
  const doc = {
    createElement:tag=>new Element(tag), createElementNS:(_,tag)=>new Element(tag),
    createTextNode:value=>new Element('#text',value), createDocumentFragment:()=>new Element('fragment'),
    defaultView:win, addEventListener(){}
  };
  class Element {
    constructor(localName, value='') {
      Object.assign(this,{localName,value,children:[],dataset:{},style:{},className:'',scrollTop:0,scrollHeight:100,ownerDocument:doc});
    }
    classList={add(){},toggle(){},contains:name=>this.className.split(' ').includes(name)};
    setAttribute(key,value){this[key]=value}
    addEventListener(){}
    focus(){}
    getBoundingClientRect(){return {top:0,bottom:0,height:0}}
    getRootNode(){return doc}
    showModal(){this.open=true}
    close(){this.open=false}
    get firstElementChild(){return this.children[0]}
    get childElementCount(){return this.children.length}
    get nextElementSibling(){return this.parent?.children[this.parent.children.indexOf(this)+1]||null}
    get textContent(){return this.value+this.children.map(e=>e.textContent).join('')}
    set textContent(value){this.children=[];this.value=value}
    append(...items){
      for(const item of items){
        const child=typeof item==='string'?new Element('#text',item):item;
        child.parent=this;this.children.push(child);
      }
    }
    remove(){if(this.parent)this.parent.children=this.parent.children.filter(e=>e!==this)}
    insertBefore(child,next){
      child.remove();child.parent=this;
      this.children.splice(next?this.children.indexOf(next):this.children.length,0,child);
    }
    all(){return [this,...this.children.flatMap(e=>e.all())]}
    querySelector(selector){return this.all().find(e=>e.classList.contains(selector.slice(1)))}
  }
  const root=new Element('div');
  const monitor=start ? start(root,win,doc) : mountMonitor(root,{language:'en',...api});
  t.after(()=>monitor.dispose());
  return {
    root, run:()=>tick(), refresh:monitor.refresh, setProject:monitor.setProject,
    click:title=>root.all().find(e=>e.title===title&&!e.hidden&&!e.disabled).onclick(),
    body:()=>root.querySelector('.log').all().filter(e=>e.classList.contains('md')&&!e.hidden).map(e=>e.textContent).join('')
  };
}
const jobId='job-11111111-1111-4111-8111-111111111111';
const job={jobId,backend:'dsh',transport:'acp',sourceBackend:'codex',state:'completed'};
const empty={events:[],hasMore:false,nextSeq:0};

test('stored diagnostics stay with the selected turn across tabs without fetching an answer',async t=>{
  const previous={schemaVersion:1,failureCode:'CONFIGURATION_OUTCOME_UNKNOWN',
    failurePhase:'configure_model',failureCauseCode:'ACP_MODEL_UNSUPPORTED',message:'PRIVATE_ERROR'};
  let current={...job,state:'unknown',observationDetails:previous},resultReads=0;
  const page=()=>({...empty,observationDetails:previous});
  const app=mount(t,{list:()=>({jobs:[current]}),conversation:page,events:page,result:()=>{resultReads++}});
  await app.run();app.click('1 alert');await app.run();
  const notice=()=>app.root.querySelector('.evidence');
  assert.equal(notice().open,true);
  assert.match(notice().textContent,/Outcome unknown · Model selection · The requested model is unsupported/);
  assert.doesNotMatch(app.root.textContent,/PRIVATE_ERROR|Task failed/);
  current={...current,state:'failed',observationDetails:{schemaVersion:1,failureCode:'RUNTIME_MODULE_MISMATCH'}};
  app.refresh();await app.run();
  assert.match(app.root.querySelector('.diagnostic').textContent,/Collaboration modules are incompatible/);
  for(const tab of ['Activity','Result','Chat']){
    app.click(tab);await app.run();
    assert.match(notice().textContent,/Runtime loading.*reload the collaboration service.*RUNTIME_MODULE_MISMATCH/);
    assert.doesNotMatch(app.root.textContent,/PRIVATE_ERROR|Model selection|Stored records only/);
  }
  assert.equal(resultReads,0);
});

test('a catalog refresh during chat scrollback keeps the turn but not the reading state of another tab',async t=>{
  const current={...job,state:'failed',observationDetails:{schemaVersion:1,failureCode:'MODEL_UNSUPPORTED'}};
  const app=mount(t,{list:()=>({jobs:[current]}),events:turnPage});
  await app.run();app.click('1 alert');await app.run();
  const scroll=app.root.querySelector('.scroll');
  scroll.clientHeight=20;
  scroll.scrollTop=11;scroll.onscroll();
  assert.equal(app.root.querySelector('.jump').hidden,false);
  app.refresh();await app.run();
  app.click('Activity');await app.run();
  assert.equal(scroll.scrollTop,scroll.scrollHeight);
  assert.equal(app.root.querySelector('.jump').hidden,true);
  scroll.scrollTop=23;scroll.onscroll();
  app.click('Chat');await app.run();
  assert.equal(scroll.scrollTop,11);
  app.click('Activity');await app.run();
  assert.equal(scroll.scrollTop,23);
});

test('completed runs expose a blocked command in the list independently of review verdict',async t=>{
  const current=reviewVerdict=>({...job,observationDetails:{schemaVersion:1,reviewVerdict,commandNotStarted:true,
    final:{availability:'independently_saved',sourceTruncated:false}}});
  let entry=current();
  const app=mount(t,{list:()=>({jobs:[entry]}),events:()=>empty});
  await app.run();app.click('1 alert');await app.run();
  for (const [verdict,label] of [[undefined,'completed'],['pass','Review passed'],['insufficient','Insufficient evidence']]) {
    entry=current(verdict);
    app.refresh();await app.run();
    const row=app.root.querySelector('.rows').firstElementChild;
    assert.match(row.querySelector('.diagnostic')?.textContent??'',/Windows.*At least one command did not start/);
    assert.ok(row.textContent.includes(label));
    assert.equal(app.root.querySelector('.badge').textContent,label);
    const summary=app.root.querySelector('.evidence').textContent;
    assert.match(summary,/Windows.*Check workspace permissions/);
    assert.doesNotMatch(summary,/Task failed/);
  }
});

test('review warnings remain on completed runs after acknowledgement and refresh on a changed verdict',async t=>{
  const reviewed=reviewVerdict=>({...job,observationDetails:{schemaVersion:1,reviewVerdict,
    final:{availability:'independently_saved',sourceTruncated:false}}});
  let current=reviewed('insufficient');
  const app=mount(t,{list:()=>({jobs:[current]}),events:()=>empty});
  await app.run();
  const badge=()=>app.root.querySelector('.badge');
  assert.equal(badge().textContent,'Insufficient evidence');
  assert.match(app.root.querySelector('.evidence').textContent,/Execution completed · Insufficient evidence/);
  app.click('Mark as read');
  assert.equal(app.root.querySelector('.attention').hidden,true);
  assert.equal(badge().className,'badge warn');
  current=reviewed('findings');
  app.refresh();await app.run();
  assert.equal(app.root.querySelector('.attention').hidden,false);
  assert.equal(badge().textContent,'Findings');
  app.click('Tasks');app.click('Done 1');await app.run();
  assert.match(app.root.querySelector('.rows').textContent,/Findings/);
  current=reviewed('pass');
  app.refresh();await app.run();
  assert.equal(app.root.querySelector('.attention').hidden,true);
  assert.equal(badge().textContent,'Review passed');
  assert.equal(badge().className,'badge ok');
  current=job;
  app.refresh();await app.run();
  assert.equal(badge().textContent,'completed');
});

test('read alerts persist locally per turn without acknowledging automatic views or altering jobs',async t=>{
  const saved=new Map();
  const storage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
  const original=Object.freeze({...job,state:'unknown',version:3,session:'sensitive-title',cwd:'/private/path'});
  let current=original;
  const open=()=>mount(t,{},(root,win)=>{
    win.localStorage=storage;
    return mountMonitor(root,{language:'en',list:()=>({jobs:[current]}),events:()=>empty});
  });
  const app=open();
  await app.run();
  app.click('1 alert');await app.run();
  assert.equal(saved.size,0);
  assert.equal(app.root.querySelector('.rows').childElementCount,1);
  app.click('Mark as read');await app.run();
  assert.equal(app.root.querySelector('.attention').hidden,true);
  assert.equal(app.root.querySelector('.rows').childElementCount,0);
  assert.match(app.root.textContent,/No pending alerts/);
  assert.equal(saved.size,1);
  assert.doesNotMatch(JSON.stringify([...saved]),/private|sensitive-title/);
  const other=open();await other.run();
  assert.equal(other.root.querySelector('.attention').hidden,true);
  other.click('Tasks');other.click('Read alerts 1');await other.run();
  assert.match(other.root.querySelector('.rows').textContent,/unknown/);
  other.click('Restore alert');await other.run();
  assert.equal(saved.size,0);
  assert.equal(other.root.querySelector('.attention').hidden,false);
  other.click('1 alert');other.click('Mark as read');
  current={...original,version:4,state:'failed'};
  other.refresh();await other.run();
  assert.equal(other.root.querySelector('.attention').hidden,false);
  assert.match(other.root.querySelector('.rows').textContent,/failed/);
});

test('restricted storage still allows read and restore, with a visible scope notice',async t=>{
  const app=mount(t,{},(root,win)=>{
    Object.defineProperty(win,'localStorage',{get(){throw new Error('sandbox')}});
    return mountMonitor(root,{language:'en',list:()=>({jobs:[{...job,state:'failed'}]}),events:()=>empty});
  });
  await app.run();
  app.click('Mark as read');app.refresh();await app.run();
  assert.match(app.root.querySelector('.notice').textContent,/only to this panel/);
  assert.equal(app.root.querySelector('.attention').hidden,true);
  app.click('Restore alert');
  assert.equal(app.root.querySelector('.attention').hidden,false);
});

test('live chat follows late reflow, incremental output and final reply, respecting scrollback and pause',async t=>{
  let current={...job,state:'running'}, extra=0;
  const events=[];
  const add=(text,kind='message.delta')=>events.push({
    jobId,seq:events.length+1,kind,visibility:'public',messageId:jobId+':answer',
    actor:{role:'assistant'},payload:{text}
  });
  add('output');
  const app=mount(t,{
    list:()=>({jobs:[current]}),
    events:({afterSeq})=>({...empty,events:events.slice(afterSeq),nextSeq:events.length})
  });
  await app.run();
  const scroll=app.root.querySelector('.scroll'),feed=app.root.querySelector('.feed');
  const info=()=>app.root.querySelector('.model-info').textContent;
  scroll.clientHeight=50;
  let top=0;
  Object.defineProperties(scroll,{
    scrollHeight:{get:()=>app.body().length*30+extra},
    scrollTop:{get:()=>top,set:value=>{top=Math.min(value,scroll.scrollHeight-scroll.clientHeight)}}
  });
  const bottom=()=>assert.equal(top,scroll.scrollHeight-scroll.clientHeight);
  feed.resized();bottom();
  assert.match(info(),/Waiting for model/);
  current={...current,turnModels:{reported:{model:'actual',reasoningEffort:'high'}}};
  app.refresh();await app.run();
  assert.equal(info(),'actual · high');
  add(' continued');await app.run();bottom();
  assert.equal(app.body(),'output continued');
  extra=160;scroll.resized();bottom();
  scroll.scrollTop=60;scroll.onscroll();
  app.click('Activity');await app.run();
  app.click('Chat');await app.run();
  feed.resized();assert.equal(top,60);
  add(' deferred');await app.run();feed.resized();
  assert.equal(top,60);
  assert.equal(app.body(),'output continued');
  scroll.scrollTop=scroll.scrollHeight;scroll.onscroll();
  assert.equal(app.body(),'output continued deferred');bottom();
  assert.equal(app.root.querySelector('.selection-hint').hidden,false);
  app.click('Task switching paused · Resume');
  assert.equal(app.root.querySelector('.selection-hint').hidden,true);
  app.click('Pin task');
  app.click('Task pinned · Unpin');
  assert.equal(app.root.querySelector('.selection-hint').hidden,true);
  app.click('Pause');
  extra+=50;const frozen=top;feed.resized();assert.equal(top,frozen);
  app.click('Resume');bottom();
  events.push({jobId,seq:events.length+1,kind:'tool.started',visibility:'public',payload:{toolKind:'read'}});
  await app.run();
  const tail=app.root.querySelector('.tail');
  assert.equal(tail.hidden,false);assert.match(tail.textContent,/Latest activity.*read/);
  current={...current,state:'completed'};
  add('final reply after the status change','message.completed');
  app.refresh();await app.run();
  assert.equal(app.body(),'final reply after the status change');bottom();
  assert.equal(tail.hidden,true);
});

test('chat and task updates show local dates across midnight and New Year',async t=>{
  const sent=new Date(2026,11,31,23,59,50).toISOString();
  const reply=new Date(2027,0,1,0,1,10).toISOString();
  const updatedAt=new Date(2027,0,1,0,2,25).toISOString();
  const events=[sent,reply].map((occurredAt,i)=>({
    jobId,occurredAt,seq:i+1,kind:'message.completed',visibility:'public',
    actor:{role:i?'assistant':'user'},payload:{text:i?'reply':'request'}
  }));
  const app=mount(t,{
    list:()=>({jobs:[{...job,createdAt:sent,updatedAt}]}),
    conversation:()=>({...empty,events,nextSeq:2})
  });
  await app.run();
  const times=el=>el.all().filter(e=>e.localName==='time');
  const chat=times(app.root.querySelector('.log'));
  assert.deepEqual(chat.map(e=>e.textContent),['2026-12-31 23:59','2027-01-01 00:01']);
  assert.deepEqual(chat.map(e=>e.dateTime),[sent,reply]);
  assert.match(chat[1].title,/^2027-01-01 00:01:10/);
  app.click('Tasks');
  const [updated]=times(app.root.querySelector('.rows'));
  assert.equal(updated.textContent,'2027-01-01 00:02');
  assert.equal(updated.dateTime,updatedAt);
});

test('details opened for an authorized off-page pin close on definitive removal',async t=>{
  let catalog={jobs:[job]},checks=0;
  const app=mount(t,{
    list:()=>catalog,conversation:()=>empty,
    lookup:()=>{checks++;return job}
  });
  await app.run();
  app.click('Pin task');
  catalog={jobs:[],hasMore:true};
  app.refresh();await app.run();
  assert.equal(checks,1);
  app.root.querySelector('.route').onclick();
  const dialog=app.root.all().find(e=>e.localName==='dialog');
  assert.equal(dialog.open,true);
  assert.ok(dialog.textContent.includes(jobId));
  catalog={jobs:[]};
  await app.run();
  assert.equal(dialog.open,false);
  assert.equal(dialog.textContent,'');
});

test('all-project search requires a click, keeps the term and clears the active filter explicitly',async t=>{
  const requests=[];
  const jobs=['/one','/two'].map((cwd,i)=>({...job,cwd,jobId:'demo-'+i,session:'common-prefix-'+i}));
  const app=mount(t,{project:'/one',list:({cwd})=>{
    requests.push(cwd);
    return {jobs:jobs.filter(j=>!cwd||j.cwd===cwd),hostProject:'/one'};
  },events:()=>empty});
  await app.run();
  app.click('Search');
  const input=app.root.querySelector('.lookup');
  assert.match(app.root.querySelector('.search-range').textContent,/Loaded sessions only · one/);
  input.value='two';input.oninput();
  assert.equal(app.root.querySelector('.results').textContent,'No matching tasks');
  assert.deepEqual(requests,['/one']);
  app.click('Search all projects');await app.run();
  const query=app.root.querySelector('.query-box');
  assert.equal(query.children[1].hidden,false);
  assert.equal(query.children[0].value,'two');
  assert.equal(app.root.querySelector('.rows').childElementCount,1);
  assert.match(app.root.querySelector('.rows').textContent,/common-prefix-1/);
  app.click('Clear search');
  assert.equal(query.children[1].hidden,true);
  assert.equal(app.root.querySelector('.rows').childElementCount,2);
});

test('active results lead back to chat and execution rows show event number and seconds',async t=>{
  const app=mount(t,{list:()=>({jobs:[{...job,state:'running'}]}),
    events:({afterSeq})=>({...empty,nextSeq:2,events:afterSeq?[]:[1,2].map(seq=>({
      jobId,seq,visibility:'public',kind:'tool.completed',toolCallId:'call-'+seq,
      occurredAt:'2026-01-01T10:00:0'+seq+'Z',payload:{toolKind:'execute',status:'completed'}
    }))})});
  await app.run();
  app.click('Result');await app.run();
  assert.match(app.root.querySelector('.loader').textContent,/In progress/);
  app.click('View latest chat');await app.run();
  assert.equal(app.root.all().find(el=>el.title==='Chat')['aria-pressed'],'true');
  app.click('Activity');await app.run();
  const rows=app.root.all().filter(el=>el.classList.contains('activity'));
  assert.equal(rows.length,2);
  for(const n of [1,2])assert.ok(rows.some(row=>row.children[0].textContent.startsWith('#'+n+' ')&&row.children[0].textContent.endsWith(':0'+n)));
});

test('late sender and responder reports update labels without replacing frozen messages or cancelling pause',async t=>{
  let current={...job,state:'running',turnModels:{requested:{reasoningEffort:'high'}}};
  const events=['user','assistant'].map((role,i)=>({jobId,seq:i+1,kind:'message.completed',
    visibility:'public',actor:{role},payload:{text:role}}));
  const app=mount(t,{list:()=>({jobs:[current]}),events:({afterSeq})=>({...empty,nextSeq:2,events:events.slice(afterSeq)})});
  await app.run();
  const labels=()=>app.root.querySelector('.log').all().filter(el=>el.classList.contains('model-info')).map(el=>el.textContent);
  const card=app.root.querySelector('.md');
  assert.deepEqual(labels(),['Model not recorded · Effort not recorded','Model pending · high (requested)']);
  app.click('Pause');
  current={...current,turnModels:{sender:{model:'sender',reasoningEffort:'medium'},reported:{model:'worker',reasoningEffort:'high'}}};
  app.refresh();await app.run();
  assert.equal(app.root.querySelector('.md'),card);
  assert.deepEqual(labels(),['sender · medium','worker · high']);
  assert.equal(app.root.querySelector('.jump').textContent,'Paused · Resume');
});

test('paused result follows terminal status but waits for resume to fetch the saved reply',async t=>{
  let done=false,reads=0;
  const app=mount(t,{
    list:()=>({jobs:[{...job,state:done?'completed':'running'}]}),
    conversation:()=>empty,
    result:()=>{reads++;return {jobId,available:true,state:'completed',text:'answer',nextOffset:6,hasMore:false}}
  });
  await app.run();app.click('Result');await app.run();app.click('Pause');
  assert.equal(app.root.all().find(el=>el.title==='Back to chat').hidden,false);
  done=true;app.refresh();await app.run();
  assert.match(app.root.querySelector('.loader').textContent,/Task completed.*Resume/);
  assert.equal(reads,0);
  app.click('Resume');await app.run();
  assert.equal(app.body(),'answer');
  assert.equal(reads,1);
  assert.doesNotMatch(app.root.querySelector('.loader').textContent,/In progress|Resume/);
});

test('desktop Result never inherits a conversation spinner or next-page controls', async t=>{
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  let resultReads=0;
  const app=mount(t,{
    list:()=>({jobs:[{...job,transport:'desktop-bridge',jobId:'d'+jobId}]}),
    conversation:()=>{started.resolve();return pending.promise},
    result:()=>{resultReads++}
  });
  const first=app.run();await started.promise;
  app.click('Result');await app.run();
  pending.resolve({...empty,nextSeq:1,hasMore:true});await first;
  assert.match(app.root.querySelector('.loader').textContent,/See chat/);
  assert.equal(app.root.querySelector('.history').hidden,true);
  assert.equal(resultReads,0);
});

test('result uses terminal evidence and changing formatting reuses saved text',async t=>{
  const old={schemaVersion:1,sourceGap:true,reasons:[]};
  const saved={...old,final:{availability:'independently_saved',characters:6,sourceTruncated:false},
    reasons:[{code:'EVENT_SINK_OVERFLOW',droppedEvents:482}]};
  let done=false,reads=0;
  const app=mount(t,{
    list:()=>({jobs:[{...job,state:done?'completed':'running',observationDetails:done?saved:old}]}),
    conversation:()=>({...empty,observationDetails:old}),
    result:()=>{reads++;return {jobId,available:true,state:'completed',text:'answer',nextOffset:6,hasMore:false}}
  });
  await app.run();app.click('Result');await app.run();
  done=true;await app.run();
  assert.match(app.root.querySelector('.evidence').textContent,/EVENT_SINK_OVERFLOW.*482/);
  assert.equal(app.body(),'answer');
  app.click('Source');app.click('Formatted');
  assert.equal(app.body(),'answer');assert.equal(reads,1);
});

for (const host of ['codex','antigravity','dsh']) test(host+' separates progress across public calls during streaming and after completion', async t=>{
  const events=[];
  const add=(kind,payload,props={})=>events.push({jobId,kind,payload,seq:events.length+1,visibility:'public',actor:{role:'assistant'},...props});
  const delta=text=>add('message.delta',{text});
  const reader={events:async({afterSeq})=>({...empty,gap:false,events:events.slice(afterSeq),nextSeq:events.length})};
  const load=endpoint=>async args=>(await readAPI(reader,endpoint,args)).value;
  let current={...job,sourceBackend:host,backend:host==='codex'?'antigravity':'codex',state:'running'};
  const app=mount(t,{
    list:()=>({jobs:[current]}),events:load('events'),
    ...(host==='dsh'&&{conversation:load('conversation'),text:load('text')})
  });
  const blocks=()=>app.root.querySelector('.log').all()
    .filter(e=>e.localName==='p'||e.classList.contains('tool-break')).map(e=>e.textContent);
  delta('先核');delta('对文档。');
  add('tool.started',{toolKind:'execute'},{toolCallId:'one'});
  await app.run();
  assert.deepEqual(blocks(),['先核对文档。']);
  add('tool.updated',{updateCount:5},{toolCallId:'one'});
  add('tool.completed',{text:'PRIVATE_OUTPUT'},{toolCallId:'one'});
  add('tool.completed',{toolKind:'execute'},{toolCallId:'two'});
  delta('已确认。');delta('继续。');
  await app.run();
  assert.deepEqual(blocks(),['先核对文档。','2 commands','已确认。继续。']);
  add('tool.completed',{toolKind:'read'},{toolCallId:'three'});
  delta('核对完毕。');
  await app.run();
  const expected=['先核对文档。','2 commands','已确认。继续。','1 tool call','核对完毕。'];
  assert.deepEqual(blocks(),expected);
  const text='先核对文档。已确认。继续。核对完毕。';
  current={...current,state:'completed'};
  add('job.completed',{state:'completed'});
  add('message.completed',{text},{messageId:jobId+':answer'});
  app.refresh();await app.run();
  assert.deepEqual(blocks(),expected);
  assert.doesNotMatch(app.root.textContent,/PRIVATE_OUTPUT/);
  app.click('Source');assert.equal(app.body(),text);
  app.click('Formatted');assert.deepEqual(blocks(),expected);
  app.click('Result');await app.run();
  assert.equal(app.body(),text);
  app.click('Chat');await app.run();
  assert.deepEqual(blocks(),expected);
});

for(const separate of [false,true])test('chat follows folded public tool state across tabs without extra reads, separate='+separate,async t=>{
  const events=[], calls=[];
  function add(kind,payload,toolCallId){
    events.push({jobId,kind,payload,toolCallId,seq:events.length+1,visibility:'public',actor:{role:'assistant'}});
  }
  add('message.completed',{text:'started'});
  add('tool.started',{toolKind:'edit',status:'in_progress'},'a');
  const reader={events:async({afterSeq})=>({...empty,gap:false,events:events.slice(afterSeq),nextSeq:events.length})};
  const load=endpoint=>async args=>{
    calls.push(endpoint);
    const out=await readAPI(reader,endpoint,args);
    assert.equal(out.ok,true);
    return out.value;
  };
  const app=mount(t,{
    list:()=>({jobs:[{...job,state:'running'}]}),
    events:load('events'),conversation:separate?load('conversation'):undefined
  });
  await app.run();
  const tail=app.root.querySelector('.tail');
  assert.equal(tail.hidden,false);
  assert.match(tail.textContent,/edit · in_progress/);
  app.click('Activity');await app.run();
  app.click('Chat');await app.run();
  calls.length=0;
  add('tool.completed',{},'a');
  add('tool.updated',{status:'in_progress'},'a');
  await app.run();
  assert.deepEqual(calls,[separate?'conversation':'events']);
  assert.match(tail.textContent,/edit · completed/);
  add('tool.started',{toolKind:'read',status:'in_progress'},'b');
  add('tool.updated',{status:'in_progress'},'a');
  await app.run();
  assert.match(tail.textContent,/read · in_progress/);
  add('message.completed',{text:'next message'});
  await app.run();
  assert.equal(tail.hidden,true);
});

test('formatting, model and status changes retain the expanded DSH message across the preview boundary',async t=>{
  const text='a'.repeat(8192)+'THE_END';
  let current={...job,state:'running'};
  const reader={events:async({afterSeq})=>({events:afterSeq?[]:[{jobId,kind:'message.completed',visibility:'public',seq:1,
    actor:{role:'assistant'},payload:{text}}],nextSeq:1,hasMore:false,gap:false})};
  let reads=0;
  const load=async(endpoint,args)=>{
    const out=await readAPI(reader,endpoint,args);
    assert.equal(out.ok,true);
    return out.value;
  };
  const app=mount(t,{
    list:()=>({jobs:[current]}),conversation:args=>load('conversation',args),
    text:args=>{reads++;return load('text',args)}
  });
  await app.run();
  assert.equal(app.body().length,8192);
  await app.click('Read full text');
  for(const toggle of ['Source','Formatted']){
    app.click(toggle);assert.equal(app.body(),text);
  }
  current={...current,turnModels:{reported:{model:'actual',reasoningEffort:'medium'}}};
  app.refresh();await app.run();
  assert.equal(app.root.querySelector('.model-info').textContent,'actual · medium');
  assert.equal(app.body(),text);
  current={...current,state:'completed'};
  app.refresh();await app.run();
  assert.equal(app.body(),text);
  assert.equal(reads,1);
});

test('MCP errors keep explicit access status and never infer denial from prose',()=>{
  for(const code of ['JOB_NOT_FOUND','MONITOR_UNAVAILABLE']){
    for(const result of [{structuredContent:{code}},{content:[{type:'text',text:JSON.stringify({code})}]}]){
      assert.throws(()=>decodeToolResult({isError:true,...result}),{code});
    }
  }
  assert.throws(()=>decodeToolResult({isError:true,content:[{type:'text',text:'JOB_NOT_FOUND'}]}), e=>!e.code);
});
const rounds = Array.from({length:10},(_,i)=>({
  ...job, jobId:'r'+(10-i), session:'follow-up', channelId:'channel',cwd:'/sample',
  createdAt:new Date(2026,10,6-i).toISOString(),
  turnModels:i===0?{sender:{model:'caller',reasoningEffort:'high'},reported:{model:'actual',reasoningEffort:'low'},requested:{model:'requested'}}:
    i===1?{declared:{model:'declared'},requested:{model:'chosen',reasoningEffort:'medium'}}:undefined
}));
function turnPage({jobId,afterSeq}) {
  const events=['user','assistant'].map((role,i)=>({jobId,seq:i+1,kind:'message.completed',visibility:'public',
    actor:{role},messageId:jobId+(i?':answer':':prompt'),payload:{text:jobId+role}}));
  return {jobId,events:events.slice(afterSeq),nextSeq:2,hasMore:false};
}

test('acknowledging one turn selects the next alert unless its detail is protected',async t=>{
  const jobs=rounds.slice(0,2).map(turn=>({...turn,state:'failed'}));
  const app=mount(t,{list:()=>({jobs}),events:turnPage});
  const row=()=>app.root.querySelector('.rows').firstElementChild;
  const picker=()=>app.root.querySelector('.turn-picker').textContent;
  await app.run();
  app.click('1 alert');await app.run();
  app.click('Mark as read');await app.run();
  assert.equal(picker(),'Turn 1 / 2');
  assert.equal(row()['aria-pressed'],'true');
  app.click('Mark as read');
  app.click('Read alerts 1');await app.run();
  app.click('Pause');app.click('Restore alert');await app.run();
  assert.equal(picker(),'Turn 2 / 2');
  assert.equal(row().dataset.key,'r9');
  assert.equal(row()['aria-pressed'],'false');
  assert.match(app.root.querySelector('.notice').textContent,/Keeping details/);
  row().onclick();await app.run();
  assert.equal(picker(),'Turn 1 / 2');
  assert.equal(row()['aria-pressed'],'true');
  assert.doesNotMatch(app.root.querySelector('.notice').textContent,/Keeping details/);
});

test('history and focused panels keep the activity boundaries of each individual turn',async t=>{
  const app=mount(t,{list:()=>({jobs:rounds.slice(0,2)}),events:({jobId,afterSeq})=>{
    const event=(seq,kind,payload)=>({jobId,seq,kind,payload,visibility:'public',actor:{role:'assistant'}});
    const events=[
      event(1,'message.delta',{text:jobId+'a'}),
      {...event(2,'tool.started',{toolKind:jobId==='r10'?'read':'execute'}),toolCallId:'same'},
      event(3,'message.delta',{text:jobId+'b'}),
      {...event(4,'message.completed',{text:jobId+'a'+jobId+'b'}),messageId:jobId+':answer'}
    ];
    return {events:events.slice(afterSeq),nextSeq:4,hasMore:false};
  }});
  await app.run();
  const expected='r9a1 commandr9br10a1 tool callr10b';
  assert.equal(app.body(),expected);
  app.click('Focus');await app.run();
  assert.equal(app.body(),expected);
  app.click('Exit focus');app.click('Tasks');await app.run();
  assert.equal(app.body(),expected);
});

test('DSH completion preview and expanded full text share verified boundaries',async t=>{
  const text='a'.repeat(5000)+'b'.repeat(5000)+'c';
  const events=['a'.repeat(5000),null,'b'.repeat(5000),null,'c',text].map((part,i)=>({
    jobId,seq:i+1,visibility:'public',actor:{role:'assistant'},
    kind:!part?'tool.completed':i===5?'message.completed':'message.delta',
    ...(!part?{toolCallId:'call'+i}:i===5?{messageId:jobId+':answer'}:{}),
    payload:part?{text:part}:{toolKind:'execute'}
  }));
  const reader={events:async({afterSeq,limit})=>({...empty,gap:false,events:events.slice(afterSeq,afterSeq+limit),nextSeq:6})};
  const load=name=>async args=>(await readAPI(reader,name,args)).value;
  const app=mount(t,{list:()=>({jobs:[job]}),conversation:load('conversation'),text:load('text')});
  await app.run();
  assert.equal(app.body(),'a'.repeat(5000)+'1 command'+'b'.repeat(3192));
  await app.click('Read full text');
  assert.equal(app.body(),'a'.repeat(5000)+'1 command'+'b'.repeat(5000)+'1 commandc');
  app.click('Source');assert.equal(app.body(),text);
});

test('one session row, chronological turns, per-turn model evidence and exact turn results',async t=>{
  const jobs=rounds.slice(0,3).map((j,i)=>({...j,jobId:'r'+(6-i)}));
  const app=mount(t,{list:()=>({jobs}),events:turnPage});
  await app.run();
  assert.equal(app.body(),'r4userr4assistantr5userr5assistantr6userr6assistant');
  const info=app.root.all().filter(e=>e.classList.contains('model-info')).map(e=>e.textContent);
  assert.deepEqual(info,['Model not recorded · Effort not recorded','Model not recorded · Effort not recorded',
    'declared (declared) · Effort not recorded','chosen (requested) · medium (requested)','caller · high','actual · low']);
  app.click('Tasks');
  assert.equal(app.root.querySelector('.rows').childElementCount,1);
  assert.match(app.root.querySelector('.rows').textContent,/3 turns/);
  app.click('Turn 3 / 3');
  app.click('Turn 2 · completed');
  await app.run();
  app.click('Result');
  await app.run();
  assert.equal(app.body(),'r5assistant');
});

test('additional previous turns load on demand and revoked history disappears even when paused',async t=>{
  let jobs=rounds;
  const app=mount(t,{list:()=>({jobs}),conversation:turnPage});
  await app.run();
  await app.run();await app.run();
  assert.doesNotMatch(app.body(),/r1user/);
  const scroll=app.root.querySelector('.scroll');
  Object.defineProperty(scroll,'scrollHeight',{get:()=>app.body().length*30});
  scroll.scrollTop=0;
  scroll.onkeydown({key:'Home'});
  app.click('Load earlier turns');
  await app.run();
  assert.match(app.body(),/^r1userr1assistant/);
  assert.equal(scroll.scrollTop,0);
  app.click('Pause');
  jobs=jobs.slice(0,2);
  app.refresh();
  await app.run();
  assert.doesNotMatch(app.body(),/r[1234]user/);
  assert.match(app.body(),/r9assistant/);
});

test('DSH monitor keeps only public model identifiers',async()=>{
  const reply=await readAPI({list:async()=>({jobs:[{...job,turnModels:{reported:{model:'native',secret:'private'},other:{model:'hidden'}}}]})},'list',{});
  assert.deepEqual(reply.value.jobs[0].turnModels,{reported:{model:'native'}});
});

test('partial scans preserve paused turns but explicit denial evicts just the denied turn',async t=>{
  let partial=false, denied=false;
  const checks=[];
  const jobs=rounds.slice(0,4);
  const app=mount(t,{
    list:()=>({partial,jobs:partial?jobs.slice(0,1):jobs}),
    lookup:id=>{
      checks.push(id);
      if(denied&&id==='r8')throw Object.assign(new Error(),{code:'JOB_NOT_FOUND'});
      return jobs.find(j=>j.jobId===id);
    },
    conversation:turnPage
  });
  await app.run();
  const body=app.body();
  app.click('Pause');
  partial=true;app.refresh();await app.run();
  assert.deepEqual(checks.sort(),['r7','r8','r9']);
  assert.equal(app.body(),body);
  partial=false;await app.run();
  assert.equal(app.body(),body);
  denied=partial=true;app.refresh();await app.run();
  assert.doesNotMatch(app.body(),/r8/);
  assert.match(app.body(),/r7assistant/);
});

test('fixed parallel column can display another turn of its own session from overview',async t=>{
  const app=mount(t,{list:()=>({jobs:rounds.slice(0,3)}),conversation:turnPage});
  await app.run();
  app.click('Pin task');
  app.click('Tasks');
  app.click('Turn 3 / 3');
  app.click('Turn 2 · completed');
  await app.run();
  app.click('Show in parallel');
  await app.run();
  assert.match(app.body(),/r9assistant$/);
  assert.doesNotMatch(app.body(),/r10user/);
});

test('unread turns load even if the three nearest turns fail',async t=>{
  let reads=0;
  const app=mount(t,{list:()=>({jobs:rounds}),conversation:args=>{
    if(['r9','r8','r7'].includes(args.jobId)){reads++;throw new Error('temporary');}
    return turnPage(args);
  }});
  await app.run();await app.run();await app.run();
  assert.match(app.body(),/^r3user/);
  assert.ok(reads<=6);
});

test('project switch replaces pinned detail, dialog and directory, including an empty destination',async t=>{
  const calls=[];
  const app=mount(t,{project:'D:/alpha',list:({cwd})=>{
    calls.push(cwd);
    return {jobs:cwd==='D:/empty'?[]:[{...job,cwd,jobId:cwd,session:cwd}]};
  },conversation:turnPage});
  await app.run();
  app.click('Pin task');
  app.click('Pause');
  app.root.querySelector('.route').onclick();
  app.setProject('d:/ALPHA/');
  assert.match(app.body(),/alphauser/);
  app.setProject('D:/beta');
  assert.doesNotMatch(app.root.textContent,/alpha/);
  await app.run();
  assert.match(app.body(),/betauser/);
  app.click('Tasks');
  app.setProject('D:/empty');
  await app.run();
  assert.equal(app.root.querySelector('.rows').childElementCount,0);
  assert.doesNotMatch(app.root.textContent,/beta/);
  assert.deepEqual(calls,['D:/alpha','D:/beta','D:/empty']);
});

test('manual project selection wins until the host changes project',async t=>{
  const jobs=['one','two'].map(name=>({...job,jobId:name,cwd:'/'+name,session:name}));
  let menus=0;
  const app=mount(t,{list:args=>{
    if(args.projectsOnly){
      assert.deepEqual(args,{projectsOnly:true});
      menus++;
      return {projects:['/one','/two'],partial:true};
    }
    return {jobs:jobs.filter(j=>!args.cwd||j.cwd===args.cwd).slice(0,1)};
  },conversation:turnPage});
  await app.run();
  assert.equal(menus,0);
  await app.click('All projects');
  assert.match(app.root.querySelector('.projects').textContent,/Project list incomplete/);
  app.click('two');
  await app.run();
  assert.equal(app.body(),'twousertwoassistant');
  assert.equal(menus,1);
  app.setProject('/one');
  await app.run();
  assert.equal(app.body(),'oneuseroneassistant');
});

test('project picker discards a late directory when the workspace changes',async t=>{
  let finish,signal;
  const app=mount(t,{list:(args,s)=>{
    if(!args.projectsOnly)return {jobs:[]};
    signal=s;
    return new Promise(resolve=>{finish=resolve});
  }});
  await app.run();
  const menu=app.click('All projects');
  app.setProject('/other');
  assert.equal(signal.aborted,true);
  finish({projects:['/stale']});
  await menu;
  assert.doesNotMatch(app.root.textContent,/stale/);
});

function mockHost(t, hostContext={}) {
  let listener, emit;
  const jobs=['one','two','three','old'].map((name,i)=>({...job,cwd:name==='old'?'/one':'/'+name,
    jobId:name,session:name,channelId:name,createdAt:new Date(2026,11,6-i).toISOString()}));
  const host={project:'/one',reads:[],lookups:[]};
  const app=mount(t,{},(root,win,doc)=>{
    const parent={postMessage({id,method,params}){
      if(!id)return;
      let result;
      if(method==='ui/initialize')result={protocolVersion:params.protocolVersion,hostInfo:{},hostCapabilities:{serverTools:{}},hostContext};
      else {
        const args=params.arguments;
        if(params.name==='collab_app_events'){
          host.reads.push(args.jobId);
          result={structuredContent:turnPage(args)};
        } else if(args.jobId){
          host.lookups.push(args.jobId);
          const target=jobs.find(j=>j.jobId===args.jobId);
          result=target?{structuredContent:{jobs:[target]}}:{isError:true,structuredContent:{code:'JOB_NOT_FOUND'}};
        } else if(args.projectsOnly){
          result={structuredContent:{projects:['/one','/two','/three']}};
        } else {
          const list=jobs.filter(j=>!args.cwd||args.cwd===j.cwd);
          result={structuredContent:{dispatchProject:host.dispatchProject,...(host.unavailable?{hostProjectUnavailable:true}:{hostProject:host.project}),
            jobs:list.slice(0,1),hasMore:list.length>1}};
        }
      }
      queueMicrotask(()=>listener({source:parent,data:{jsonrpc:'2.0',id,result}}));
    }};
    emit=(method,params)=>listener({source:parent,data:{jsonrpc:'2.0',method:'ui/notifications/'+method,params}});
    Object.assign(win,{parent,addEventListener(name,handler){if(name==='message')listener=handler},removeEventListener(){}});
    doc.getElementById=()=>root;
    return {dispose:startMonitor(win,doc).stop};
  });
  return Object.assign(host,app,{
    notify:params=>emit('host-context-changed',params),
    open:args=>emit('tool-input',{arguments:args}),
    async poll(){await app.run();await app.run()}
  });
}

test('dispatch follows the issuing conversation over roots, without undoing manual navigation',async t=>{
  const app=mockHost(t,{cwd:'/one'});
  app.dispatchProject='/two';
  await app.poll();
  await app.run();
  assert.equal(app.body(),'twousertwoassistant');
  app.notify({cwd:'/one'});
  await app.poll();
  assert.equal(app.body(),'twousertwoassistant');
  await app.click('two');
  app.click('three');
  await app.poll();
  assert.equal(app.body(),'threeuserthreeassistant');
  app.dispatchProject='/one';
  app.unavailable=true;
  await app.poll();
  assert.equal(app.body(),'oneuseroneassistant');
  app.dispatchProject=undefined;
  app.unavailable=false;
  app.project='/two';
  await app.poll();
  assert.equal(app.body(),'twousertwoassistant');
});

test('explicit project and job links win over an initial dispatch hint',async t=>{
  for(const args of [{cwd:'/one'},{jobId:'old'}]){
    const app=mockHost(t);
    app.dispatchProject='/two';
    app.open(args);
    await app.poll();
    await app.poll();
    assert.equal(app.body(),args.cwd?'oneuseroneassistant':'olduseroldassistant');
  }
});

test('MCP App switches in place on both snapshot workspace changes and host context notifications',async t=>{
  for(const workspacePaths of [[],['/one','/two'],['/one']]){
    const app=mockHost(t,{workspacePaths});
    await app.poll();
    assert.equal(app.body(),'oneuseroneassistant');
    app.project='/two';
    await app.poll();
    assert.equal(app.body(),'twousertwoassistant');
    app.notify({workspacePaths:['file:///three']});
    assert.doesNotMatch(app.root.textContent,/two/);
    await app.run();
    assert.equal(app.body(),'threeuserthreeassistant');
  }
});

test('cwd open updates the host baseline even when an old roots snapshot repeats',async t=>{
  const app=mockHost(t);
  await app.poll();
  app.open({cwd:'/two'});
  await app.poll();
  assert.equal(app.body(),'twousertwoassistant');
  app.notify({cwd:'/one'});
  assert.doesNotMatch(app.root.textContent,/two/);
  await app.run();
  assert.equal(app.body(),'oneuseroneassistant');
});

test('initial and cross-project job links resolve exact authorized turns before reading history',async t=>{
  const app=mockHost(t,{cwd:'/one'});
  app.open({jobId:'old'});
  await app.poll();
  await app.run();
  assert.equal(app.body(),'olduseroldassistant');
  assert.ok(app.reads.every(id=>id==='old'));
  app.open({jobId:'two'});
  await app.poll();
  assert.equal(app.root.querySelector('.project').textContent,'two');
  assert.equal(app.body(),'twousertwoassistant');
  assert.doesNotMatch(app.root.querySelector('.notice').textContent,/授权/);
  app.open({jobId:'denied'});
  await app.run();
  assert.match(app.root.querySelector('.notice').textContent,/授权/);
  assert.equal(app.reads.includes('denied'),false);
});

test('overview retains an off-page cross-project link across repeated polls',async t=>{
  const app=mockHost(t,{locale:'en'});
  app.project='/two';
  await app.poll();
  app.click('Tasks');
  app.open({jobId:'old'});
  await app.poll();
  assert.equal(app.body(),'olduseroldassistant');
  await app.poll();
  assert.equal(app.body(),'olduseroldassistant');
  assert.equal(app.root.querySelector('.project').textContent,'one');
});

test('a repeated initialization root does not undo a cross-project link received before connect',async t=>{
  const app=mockHost(t,{cwd:'/one'});
  app.open({jobId:'two'});
  await app.poll();
  await app.run();
  assert.equal(app.body(),'twousertwoassistant');
  app.notify({cwd:'/one'});
  await app.poll();
  assert.equal(app.body(),'twousertwoassistant');
  assert.ok(app.reads.every(id=>id==='two'));
});

test('a denied link cannot turn an automatic root into a manual selection',async t=>{
  const app=mockHost(t,{locale:'en'});
  await app.poll();
  app.open({jobId:'denied'});
  await app.run();
  assert.match(app.root.querySelector('.notice').textContent,/access revoked/);
  app.unavailable=true;
  await app.poll();
  assert.match(app.root.querySelector('.notice').textContent,/Retrying/);
  assert.equal(app.root.querySelector('.log'),undefined);
});

test('unavailable host roots clear the automatic project, retry and respect explicit selections',async t=>{
  const app=mockHost(t,{locale:'en'});
  await app.poll();
  app.unavailable=true;
  await app.poll();
  assert.match(app.root.querySelector('.notice').textContent,/Retrying/);
  assert.equal(app.root.querySelector('.log'),undefined);
  app.unavailable=false;
  await app.poll();
  assert.equal(app.body(),'oneuseroneassistant');
  await app.click('one');
  app.click('three');
  app.unavailable=true;
  await app.poll();
  assert.equal(app.body(),'threeuserthreeassistant');
  app.unavailable=false;
  await app.run();
  assert.equal(app.body(),'threeuserthreeassistant');
  app.project='/two';
  await app.poll();
  assert.equal(app.body(),'twousertwoassistant');
});
