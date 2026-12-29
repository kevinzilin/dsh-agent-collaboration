// Only copied into the throwaway offline smoke workspace as the `acp` script.
const { createInterface } = require('node:readline');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const mockCodex = process.env.MOCK_CODEX === '1';
assert.equal(process.env.DSH_COLLAB_CODEX_TO_AGY, mockCodex || process.env.MOCK_DSH ? undefined : '1');
if (existsSync('startup')) process.exit(1);
if (!mockCodex) assert.equal(process.env.SUB_API_KEY, undefined);
if (mockCodex && process.platform==='win32') {
  assert.ok(existsSync(process.env.CODEX_POWERSHELL_PATH));
  assert.ok(process.env.DSH_ACP_TEMP && process.env.DSH_ACP_TEMP===process.env.TEMP);
  assert.ok(existsSync(process.env.DSH_ACP_TEMP));
  assert.match(process.env.PYTHONPATH,/windows-python/);
}
const send = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...msg}) + '\n');
const choices = {model:['neon','carbon'], ...(mockCodex
  ? {reasoning_effort:['low','high'],mode:['read-only','workspace-write','agent','agent-full-access']}
  : {thought_level:['low','high']})};
const options = () => Object.entries(choices).map(([id,values]) => ({ id, category:id==='reasoning_effort'?'thought_level':id,
  type:'select',name:id,currentValue:state[id],options:values.map(value => ({value,name:value})) }));
let confirmedMode;
let state;
const pending = new Map();
function permission(kind) {
  const id = 'check-' + kind;
  const reply = Promise.withResolvers();
  pending.set(id, reply);
  send({id,method:'session/request_permission',params:{sessionId:state.sessionId,
    toolCall:{toolCallId:id,title:kind,kind},
    options:[{kind:'allow_once',optionId:'yes',name:'Allow once'},{kind:'reject_once',optionId:'no',name:'Deny'}]}});
  return reply.promise;
}
createInterface({input:process.stdin}).on('line', async line => {
  const { id, method, params:p, result:reply } = JSON.parse(line);
  if (id == null) return;
  if (pending.has(id)) {
    pending.get(id).resolve(reply.outcome.optionId);
    pending.delete(id);
    return;
  }
  let result = {};
  if (method === 'initialize') result = { protocolVersion:1, agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}} };
  else if (method === 'session/new') {
    assert.deepEqual(p.mcpServers, []);
    state = { sessionId:require('node:crypto').randomUUID(), model:'neon', thought_level:'high', reasoning_effort:'high', mode:'read-only', count:0 };
    result = {sessionId:state.sessionId,configOptions:options()};
  } else if (['session/load','session/resume'].includes(method)) {
    state=JSON.parse(readFileSync('saved.json','utf8')); assert.equal(p.sessionId,state.sessionId);
    if (existsSync('ignore-replay')) state.model='carbon';
    result={configOptions:options()};
  } else if (method === 'session/set_config_option') {
    assert.equal(p.sessionId,state.sessionId);
    assert.ok(choices[p.configId].includes(p.value));
    if (p.configId === 'mode') confirmedMode=p.value;
    const ignored=existsSync('ignore-replay') && p.configId==='model';
    if (!ignored) state[p.configId]=p.value;
    result={configOptions:ignored ? [] : options()};
  } else if (method === 'session/prompt') {
    assert.equal(p.sessionId,state.sessionId);
    // Let the smoke test inspect the running job before the first response.
    const deadline = Date.now() + 15000;
    while (existsSync('hold-prompt') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    if (mockCodex) assert.ok(confirmedMode && confirmedMode===state.mode);
    if(mockCodex && existsSync('stop-on-denial')) {
      for(const update of [
        {sessionUpdate:'tool_call',title:'local check',kind:'execute',status:'in_progress'},
        {sessionUpdate:'tool_call_update',status:'failed',_meta:{terminal_output_delta:{data:'CreateProcessAsUserW failed: 5 (access denied)'}}}
      ]) send({method:'session/update',params:{sessionId:p.sessionId,update:{...update,toolCallId:'launch'}}});
    }
    if (existsSync('disconnect')) {
      state.count++;
      writeFileSync('saved.json',JSON.stringify(state));
      process.exit(2);
    }
    const approvals = (mockCodex ? ' mode='+confirmedMode : '') +
      (mockCodex || existsSync('probe-approvals') ? ` edit=${await permission('edit')} execute=${await permission('execute')}` : '');
    const text = `${state.model}/${mockCodex ? state.reasoning_effort : state.thought_level} #${++state.count}${approvals}`;
    send({method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    const denied = mockCodex && existsSync('stop-on-denial');
    if (denied) assert.match(approvals,/execute=no$/);
    result={stopReason:denied?'cancelled':'end_turn'};
  } else if (method !== 'session/close') return send({id,error:{code:-32601,message:'unsupported fixture operation'}});
  if (state) writeFileSync('saved.json',JSON.stringify(state));
  send({id,result});
});
