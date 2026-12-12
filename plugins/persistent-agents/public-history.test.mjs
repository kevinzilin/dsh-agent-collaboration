import test from 'node:test';
import assert from 'node:assert/strict';
import { publicHistory } from './public-history.mjs';

const fixture = messages => ({ schema:'acpx.session.v1', acpxRecordId:'fixture-record', acpSessionId:'fixture-native',
  updated_at:'2026-12-01T00:00:00.000Z', messages, title:'PRIVATE', argv:['PRIVATE'], credentials:'PRIVATE' });
const user = (...content) => ({ User:{id:'user-1',content} });
const agent = (...content) => ({ Agent:{content,tool_results:{call:{content:{Text:'PRIVATE'}}}} });
const text = Text => ({Text});
const entries = record => publicHistory(record).rows[0].entries;

test('history extracts only explicit user/assistant text and retains the old success envelope',()=>{
  const record=fixture(['Resume',user(text('question'),{Mention:{content:'PRIVATE'}},{Audio:{data:'PRIVATE'}}),
    agent({Thinking:{text:'PRIVATE'}},text('first '),{RedactedThinking:'PRIVATE'},{ToolUse:{name:'PRIVATE'}},text('answer')),
    {Agent:{content:[text('PRIVATE')]},User:{content:[text('PRIVATE')]}},
    agent({Text:'PRIVATE',Thinking:{text:'PRIVATE'}},{Text:'PRIVATE',visibility:'private'}),
    {Agent:{content:[text('PRIVATE')],role:'analysis'}},{System:{content:[text('PRIVATE')]}},
    {role:'assistant',textPreview:'PRIVATE'}]);
  const timestamp=record.updated_at;
  const result=publicHistory(record);
  assert.deepEqual(result,{ok:true,exitCode:0,text:'',stopReason:null,truncated:false,rows:[{id:'fixture-record',sessionId:'fixture-native',limit:10,count:2,
    entries:[{role:'user',textPreview:'question',timestamp},{role:'assistant',textPreview:'first answer',timestamp}]}]});
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
});

test('credentials split across tool blocks, native user chunks and a history limit are not returned',()=>{
  const record=fixture([user(text('passwor')),user(text('d=')),user(text('PRIVATE hello')),
    agent(text('api_'),{Thinking:{text:'PRIVATE'}},text('key=PRI'),{ToolUse:{name:'PRIVATE'}},text('VATE ok'))]);
  assert.doesNotMatch(JSON.stringify(publicHistory(record,2)),/PRIVATE/);
  assert.equal(entries(record).at(-1).textPreview,'api_key=[REDACTED] ok');
  assert.equal(publicHistory(record,1).rows[0].count,1);
  assert.equal(entries(fixture([agent({Thinking:{text:'PRIVATE'}})])).length,0);
});

test('invalid inputs, oversized records and hostile accessors do not expose their contents',()=>{
  const hostile=fixture([]);Object.defineProperty(hostile,'messages',{get(){throw Error('PRIVATE C:\\Users\\example\\PRIVATE');}});
  for(const record of [null,hostile,{...fixture([]),acpSessionId:'../PRIVATE'},fixture(null),fixture(Array(100001)),fixture([agent(text('x'.repeat(16*1024*1024+1)))])]){
    assert.throws(()=>publicHistory(record),e=>e.code==='HISTORY_UNAVAILABLE' && !e.details && !e.cause && !e.message.includes('PRIVATE'));
  }
  for(const limit of [0,-1,101,1.5,'10'])assert.throws(()=>publicHistory(fixture([]),limit),{code:'HISTORY_UNAVAILABLE'});
  assert.equal(entries({...fixture([user(text('hello'))]),updated_at:'PRIVATE'})[0].timestamp,null);
});

test('preview truncation and JSON byte budgets apply only after redaction and retain newest entries',()=>{
  const messages=Array.from({length:99},()=>agent(text('\u0000漢'.repeat(9000))));
  messages.push(user(text('newest')));
  const out=publicHistory(fixture(messages),100);
  assert.ok(out.truncated);assert.ok(Buffer.byteLength(JSON.stringify(out))<=512*1024);
  assert.equal(out.rows[0].entries.at(-1).textPreview,'newest');
  assert.ok(out.rows[0].entries.every(v=>v.textPreview.length<=8192));
});
