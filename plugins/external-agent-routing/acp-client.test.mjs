import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { AcpClient, catalog, selectSession, selectSessionState, prepareTaskSession } from './acp-client.js';
import { optionValues } from '../../integrations/collaboration-mcp-core/session-options.mjs';
import { registerRouting } from './index.js';
const fixture=()=>({sessionId:'s',configOptions:[{id:'model',category:'model',currentValue:'a',options:[{value:'a'},{value:'b'}]},{id:'reasoning_effort',category:'thought_level',currentValue:'high',options:[{value:'low'},{value:'high'}]}]});
test('select model then effort, verify exact acknowledgement',async()=>{const s=fixture(),calls=[];const rpc=async(m,p)=>{calls.push(p);s.configOptions=s.configOptions.map(o=>o.id===p.configId?({...o,currentValue:p.value}):o);return {configOptions:s.configOptions}};const selected=await selectSession({rpc},s,{model:'b',reasoning_effort:'low'});assert.deepEqual(calls.map(c=>c.configId),['model','reasoning_effort']);assert.equal(selected.reasoning_effort,'low')});
test('unknown model fails before RPC',async()=>{await assert.rejects(selectSession({rpc:()=>assert.fail()},fixture(),{model:'fake'}),/Unsupported model/)});
test('unsupported effort fails, never silently ignored',async()=>{await assert.rejects(selectSession({rpc:()=>assert.fail()},fixture(),{reasoning_effort:'ultra'}),/Unsupported thought_level/)});
test('unconfirmed setter fails closed',async()=>{await assert.rejects(selectSession({rpc:async()=>({configOptions:fixture().configOptions})},fixture(),{model:'b'}),/did not apply/)});
test('defaults are preserved without setter',async()=>{assert.deepEqual(await selectSession({rpc:()=>assert.fail()},fixture(),{}),{model:'a',reasoning_effort:'high'})});
test('legacy ACP setter updates the temporary catalog without mutating the initial session', async () => {
  const session = { sessionId:'s', models:{ currentModelId:'a', availableModels:[{modelId:'b'}] } };
  const client = Object.freeze({ async rpc(method) { assert.equal(method, 'session/set_model'); return {}; } });
  const { state, selected } = await selectSessionState(client, session, { model:'b' });
  assert.equal(selected.model, 'b');
  assert.equal(catalog(state).models.currentModelId, 'b');
  assert.equal(session.models.currentModelId, 'a');
  await assert.rejects(selectSession({}, session, { reasoning_effort:'high' }), /does not advertise/);
});
test('grouped options flattened',()=>assert.deepEqual(optionValues({options:[{group:'g',options:[{value:'x'}]}]}),[{value:'x'}]));
test('model-specific effort choices refreshed',async()=>{const s=fixture();await assert.rejects(selectSession({rpc:async()=>({configOptions:[{...s.configOptions[0],currentValue:'b'},{...s.configOptions[1],options:[{value:'low'}]}]})},s,{model:'b',reasoning_effort:'high'}),/Unsupported/)});
test('setting effort cannot change confirmed model',async()=>{const s=fixture();let n=0;await assert.rejects(selectSession({rpc:async()=>({configOptions:s.configOptions.map(o=>o.id==='model'?({...o,currentValue:++n===1?'b':'a'}):({...o,currentValue:'low'}))})},s,{model:'b',reasoning_effort:'low'}),/changed the requested model/)});
test('orchestrator without thought-level rejects explicit effort',async()=>{const s={sessionId:'s',configOptions:[{id:'model',category:'model',currentValue:'orchestrator',options:[{value:'orchestrator'}]}]};await assert.rejects(selectSession({},s,{reasoning_effort:'high'}),/does not advertise/)});
function child(){return {stdin:new PassThrough(),stdout:new PassThrough(),done:new Promise(()=>{})}}
test('abort rejects pending RPC',async()=>{const c=child(),a=new AbortController(),rpc=new AcpClient(c,{signal:a.signal});const p=rpc.rpc('initialize',{});a.abort();await assert.rejects(p,/cancelled/);rpc.close()});
test('unexpected EOF rejects pending RPC',async()=>{const c=child(),rpc=new AcpClient(c);const p=rpc.rpc('initialize',{});c.stdout.end();await assert.rejects(p,/closed/);rpc.close()});
test('RPC timeout is bounded',async()=>{const c=child(),rpc=new AcpClient(c,{timeoutMs:5});await assert.rejects(rpc.rpc('initialize',{}),/timeout/);rpc.close()});
test('default rejects permission, no filesystem capability',async()=>{const c=child(),rpc=new AcpClient(c);let response='';c.stdin.on('data',b=>response+=b);c.stdout.write(JSON.stringify({id:12,method:'session/request_permission',params:{options:[{kind:'allow_once',optionId:'yes'}]}})+'\n');assert.equal(JSON.parse(response).result.outcome.outcome,'cancelled');rpc.close()});

test('DSH one-shot Codex confirms native read-only after model and effort, without changing Antigravity', async () => {
  const session = fixture(), calls = [];
  session.configOptions.push({ id: 'mode', category: 'mode', currentValue: 'agent' });
  const client = { rpc: async (method, params) => {
    assert.equal(method, 'session/set_config_option');
    assert.equal(params.sessionId, session.sessionId);
    calls.push([params.configId, params.value]);
    session.configOptions.find(o => o.id === params.configId).currentValue = params.value;
    return { configOptions: session.configOptions };
  } };
  const selected = await prepareTaskSession(client, session, { backend: 'codex', model: 'b', reasoning_effort: 'low' });
  assert.deepEqual(selected, { model: 'b', reasoning_effort: 'low' });
  assert.deepEqual(calls, [['model','b'], ['reasoning_effort','low'], ['mode','read-only']]);
  await assert.rejects(prepareTaskSession({rpc:async (method,params)=>{
    const response=await client.rpc(method,params);
    if(params.configId==='mode')response.configOptions[0].currentValue='a';
    return response;
  }},session,{backend:'codex',model:'b'}),/did not retain/);
  await prepareTaskSession({ rpc: () => assert.fail() }, fixture(), { backend: 'antigravity' });
  await assert.rejects(prepareTaskSession({ rpc: async () => ({ configOptions: [] }) }, fixture(), { backend: 'codex' }),
    { code: 'CODEX_MODE_UNCONFIRMED' });
});

test('abort or timeout sends a targeted cancellation for the pending one-shot prompt', async () => {
  for (const abort of [true, false]) {
    const proc = child(), controller = new AbortController(), sent = [];
    proc.stdin.on('data', data => sent.push(JSON.parse(data)));
    const client = new AcpClient(proc, { signal: controller.signal, timeoutMs: 10 });
    const prompt = client.rpc('session/prompt', { sessionId: 'temporary', prompt: [] });
    if (abort) controller.abort();
    await assert.rejects(prompt, abort ? /cancelled/ : /timeout/);
    assert.deepEqual(sent.map(m => m.method), ['session/prompt', 'session/cancel']);
    assert.equal(sent[1].params.sessionId, 'temporary');
    client.close();
  }
});

test('one-shot providers filter private ACP frames before output accounting and send literal Codex tasks', async () => {
  const providers = new Map(), sent = [];
  let publicText;
  function spawn() {
    const proc = child();
    proc.waitForExit = async () => true;
    const send = frame => proc.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...frame }) + '\n');
    proc.stdin.on('data', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') return send({ id, result:{} });
      if (method === 'session/new') return send({ id, result:{ sessionId:'test' } });
      if (method === 'session/set_config_option') return send({ id, result:{configOptions:[{id:'mode', currentValue:'read-only'}]} });
      assert.equal(method,'session/prompt');
      sent.push(params.prompt);
      function chunk(text, hiddenAt) {
        const content = { type:'text', text }, update = { sessionUpdate:'agent_message_chunk', content };
        const params = { sessionId:'test', update }, frame = { method:'session/update', params };
        if (hiddenAt) ({frame,params,update,content})[hiddenAt]._meta = { vendor:{visibility:'private'} };
        send(frame);
      }
      for (const level of ['frame','params','update','content']) chunk('PRIVATE-' + level, level);
      if (publicText) chunk(publicText);
      send({ id, result:{ stopReason:'end_turn' } });
    });
    return proc;
  }
  const spec = { command:process.execPath, args:[] };
  registerRouting({
    subagents:{ registerProvider: provider => providers.set(provider.name,provider) },
    tools:{ register() {} }, subprocess:{ spawn },
  }, { backends:{ codex:spec, antigravity:spec } }, { defineTool:t=>t, subprocessRunHandle:h=>h });
  const prompt = [{ type:'text', text:'  /mode agent' }];
  for (const backend of ['codex','antigravity']) {
    const provider = providers.get('local-external-routing-' + backend);
    for (publicText of [undefined, 'x'.repeat(2 * 1024 * 1024)]) {
      const handle = await provider.start({ cwd:process.cwd(), signal:new AbortController().signal, prompt });
      const result = await handle.result;
      await handle.teardown();
      const text = sent.at(-1)[0].text;
      if (backend === 'codex') assert.ok(text.endsWith(prompt[0].text) && !text.trimStart().startsWith('/'));
      else assert.deepEqual(sent.at(-1),prompt);
      if (publicText) {
        assert.equal(result.stopReason,'completed');
        assert.ok(result.output[0].text.endsWith(publicText));
        assert.doesNotMatch(result.output[0].text,/PRIVATE/);
      } else {
        assert.equal(result.stopReason,'error');
        assert.deepEqual(result.output,[]);
        assert.match(result.diagnostic,/no assistant text/);
      }
    }
  }
});
