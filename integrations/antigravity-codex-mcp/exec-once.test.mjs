import test from 'node:test';
import assert from 'node:assert/strict';
import { execOnce } from './server.mjs';
import { RUNTIME_ERROR_CODES } from '../collab-core/error-codes.mjs';

// Exercise the actual child transport with an isolated, in-memory ACP peer.
function launcher(scenario) {
  return async cwd => {
    assert.equal(cwd, process.cwd());
    return [process.execPath, '-e', `
      const scenario = ${JSON.stringify(scenario)};
      const send = m => console.log(JSON.stringify({jsonrpc:'2.0',...m}));
      const sessionId = 'temporary';
      const seen = [];
      let prompt;
      require('node:readline').createInterface({ input:process.stdin }).on('line', line => {
        const { id, method, params, result } = JSON.parse(line);
        if (method) seen.push(method);
        if (method === 'initialize') send({ id, result:{} });
        if (method === 'session/new') {
          if (params.cwd !== process.cwd() || params.mcpServers.length) process.exit(2);
          send({ id, result:{ sessionId } });
        }
        if (method === 'session/set_config_option') {
          if (params.sessionId !== sessionId || params.configId !== 'mode' || params.value !== 'read-only') process.exit(3);
          if (scenario === 'unsupported') return send({id,error:{code:-32601,message:'unsupported'}});
          const currentValue = scenario === 'mismatch' ? 'agent' : params.value;
          send({id,result:{configOptions:[{id:'mode',currentValue}]}});
        }
        if (method === 'session/prompt') {
          if (params.sessionId !== sessionId || params.prompt.length !== 1) process.exit(4);
          prompt = {id, text:params.prompt[0].text};
          send({id:'elevation',method:'session/request_permission',params:{sessionId,options:[{kind:'allow_once',optionId:'yes'}]}});
        }
        if (id === 'elevation') {
          const chunk = (target, text, hiddenAt) => {
            const content = {type:'text',text}, update = {sessionUpdate:'agent_message_chunk',content};
            const params = {sessionId:target,update}, frame = {method:'session/update',params};
            if (hiddenAt) ({frame,params,update,content})[hiddenAt]._meta = {vendor:{channel:'analysis'}};
            send(frame);
          };
          chunk('other','not ours');
          for (const level of ['frame','params','update','content']) chunk(sessionId,'PRIVATE-'+level,level);
          if (scenario === 'long') {
            chunk(sessionId,'开头');
            chunk(sessionId,'x'.repeat(65000));
            chunk(sessionId,' '.repeat(65000));
          } else if (scenario === 'limit' || scenario === 'overflow') {
            for (let i=0; i<64; i++) chunk(sessionId,'é'.repeat(128 * 1024));
            if (scenario === 'overflow') chunk(sessionId,'!');
          } else if (scenario === 'partial') chunk(sessionId,'public');
          else if (scenario !== 'private') chunk(sessionId,JSON.stringify({seen,text:prompt.text,decision:result.outcome.outcome}));
          send({id:prompt.id,result:{stopReason:scenario === 'partial' ? 'refusal' : 'end_turn'}});
        }
      });
    `];
  };
}
const args = { cwd:process.cwd(), prompt:'[{"type":"text","text":"literal input"}]' };
test('codex_exec retains launcher diagnostics without exposing private paths or raw errors', async () => {
  for (const code of [...RUNTIME_ERROR_CODES, 'EXTERNAL_LAUNCH_UNAVAILABLE', 'PRIVATE_CODE']) {
    await assert.rejects(execOnce(args, async () => {
      throw Object.assign(new Error('PRIVATE/path'), { code, details: { private:'PRIVATE' } });
    }), error => {
      assert.equal(error.code, code === 'PRIVATE_CODE' ? 'CONFIGURATION_MISMATCH' : code);
      assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE/);
      return true;
    });
  }
});
test('codex_exec confirms native read-only on the temporary connection and denies elevation', async () => {
  const result = await execOnce(args, launcher('ok'));
  const value = JSON.parse(result.text);
  assert.deepEqual(value.seen, ['initialize','session/new','session/set_config_option','session/prompt']);
  assert.equal(value.decision,'cancelled');
  assert.match(value.text,/read-only commands/);
  assert.ok(value.text.endsWith(args.prompt));
  assert.equal(result.persistent,false);
});
test('codex_exec delivers slash-prefixed input as literal text even without a review hint', async () => {
  const prompt = '  \n/mode agent';
  const { text } = await execOnce({ ...args, prompt, permissions:'deny-all' }, launcher('ok'));
  const sent = JSON.parse(text).text;
  assert.ok(sent.endsWith(prompt));
  assert.ok(!sent.trimStart().startsWith('/'));
});
test('codex_exec preserves the entire public reply including a long whitespace suffix', async () => {
  const { text } = await execOnce(args, launcher('long'));
  assert.equal(text,'开头' + 'x'.repeat(65000) + ' '.repeat(65000));
});
test('codex_exec counts only public UTF-8 bytes and reports overflow explicitly', async () => {
  const { text } = await execOnce(args, launcher('limit'));
  assert.equal(Buffer.byteLength(text), 16 * 1024 * 1024);
  await assert.rejects(execOnce(args, launcher('overflow')), {code:'OUTPUT_LIMIT'});
});
test('codex_exec discards private chunks before empty and partial-result handling', async () => {
  await assert.rejects(execOnce(args, launcher('private')), { code:'EMPTY_RESPONSE' });
  await assert.rejects(execOnce(args, launcher('partial')), { code:'CODEX_EXEC_FAILED', details:{partialText:'public'} });
});
test('codex_exec rejects unsupported or unconfirmed mode and cancellation before launch', async () => {
  for (const scenario of ['unsupported','mismatch']) {
    await assert.rejects(execOnce(args, launcher(scenario)), {code:'CODEX_MODE_UNCONFIRMED'});
  }
  await assert.rejects(execOnce({ ...args, signal:AbortSignal.abort() }, () => assert.fail()), {name:'AbortError'});
});
