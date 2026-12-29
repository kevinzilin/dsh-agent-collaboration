import test from 'node:test';
import assert from 'node:assert/strict';
import { createWindowsEvidence } from './windows-evidence.mjs';
import { publicError, validFailureDetails } from '../../integrations/collab-core/projection.mjs';

const cases = [
  ["PermissionError: [WinError 5] Access denied: 'C:\\test\\Temp\\PRIVATE'", 'WINDOWS_TEMP_DENIED'],
  ['CreateProcessAsUserW failed: 5 (Access denied)', 'WINDOWS_PROCESS_DENIED'],
  ["Access to the path '\\\\.\\pipe\\LOCAL\\PRIVATE' is denied.", 'WINDOWS_PIPE_DENIED'],
  ["PermissionError: [WinError 5] Access is denied: '\\\\.\\pipe\\LOCAL\\PRIVATE'", 'WINDOWS_PIPE_DENIED'],
  ["PermissionError: [WinError 5] Access is denied: '\\\\\\\\.\\\\pipe\\\\LOCAL\\\\PRIVATE'", 'WINDOWS_PIPE_DENIED'],
  ["File \"C:\\Python313\\Lib\\asyncio\\windows_utils.py\", line 70, in pipe\n    h2 = _winapi.CreateFile(address)\nPermissionError: [WinError 5] Access is denied", 'WINDOWS_PIPE_DENIED'],
];
function command(e, id, text, status, kind='execute', meta={}) {
  const send = update => e.observe({params:{update:{toolCallId:id,...update}}});
  send({sessionUpdate:'tool_call', kind});
  for (let i=0;i<text.length;i+=11)
    send({sessionUpdate:'tool_call_update',_meta:{...meta, terminal_output_delta:{data:text.slice(i,i+11)}}});
  send({sessionUpdate:'tool_call_update', status});
}
test('Windows evidence stays private and bounded to the last relevant public command',()=>{
  for (const [text,code] of cases) {
    const e=createWindowsEvidence();
    command(e,'private',text,'failed','execute',{visibility:'private'});
    command(e,'other',text,'failed','edit');
    assert.equal(e.cause(),undefined);
    command(e,'run',text,'failed');
    command(e,'approval','','failed');
    assert.equal(e.cause(),code);
    command(e,'different','unrelated failure','failed');
    assert.equal(e.cause(),undefined);
    command(e,'nonpipe','_winapi.CreateFile("C:\\\\work\\\\file.txt")\nPermissionError: [WinError 5] Access is denied','failed');
    assert.equal(e.cause(),undefined);
    command(e,'retry',text,'failed');
    command(e,'success','ok','completed');
    assert.equal(e.cause(),undefined);
  }
});
test('numeric process errors are delimited by output or the end of a failed command, never a chunk boundary',()=>{
  const prefix='CreateProcessAsUserW failed: 5';
  for (const [suffix,expected] of [['0',undefined],['01 (other)',undefined],['','WINDOWS_PROCESS_DENIED'],['\r\n','WINDOWS_PROCESS_DENIED']]) {
    const e=createWindowsEvidence();
    const send=update=>e.observe({params:{update:{toolCallId:'run',sessionUpdate:'tool_call_update',...update}}});
    send({sessionUpdate:'tool_call',kind:'execute'});
    for(const data of [prefix,suffix])send({_meta:{terminal_output_delta:{data}}});
    assert.equal(e.cause(),undefined);
    send({status:'failed'});
    assert.equal(e.cause(),expected);
  }
});
test('successful searches, private calls and later unmarked fragments cannot supply evidence',()=>{
  for(const [text] of cases){
    const e=createWindowsEvidence();
    command(e,'rg',text,'completed');
    assert.equal(e.cause(),undefined);
    const send=update=>e.observe({params:{update:{toolCallId:'hidden',sessionUpdate:'tool_call_update',...update}}});
    send({sessionUpdate:'tool_call',kind:'execute'});
    send({_meta:{terminal_output_delta:{data:text}}});
    send({_meta:{visibility:'private'}});
    send({_meta:{terminal_output_delta:{data:text}},status:'failed'});
    assert.equal(e.cause(),undefined);
  }
});
test('terminal output requires a failed call and a later private marker invalidates the same call',()=>{
  const e=createWindowsEvidence();
  const send=update=>e.observe({params:{update:{toolCallId:'terminal',sessionUpdate:'tool_call_update',...update}}});
  send({sessionUpdate:'tool_call',kind:'execute'});
  send({_meta:{terminal_output:{data:cases[0][0]}},status:'failed'});
  assert.equal(e.cause(),cases[0][1]);
  send({visibility:'private'});
  assert.equal(e.cause(),undefined);
});
test('only the matching safe error pairs survive projection and storage validation',()=>{
  for(const [text,causeCode] of cases) {
    const code='TURN_CANCELLED_AFTER_DENIAL';
    const error=publicError({code,details:{causeCode,stderr:text}});
    assert.deepEqual(error.details,{causeCode});
    assert.ok(validFailureDetails(code,error.details));
    assert.equal(validFailureDetails(code,{causeCode,stdout:text}),false);
    for(const other of ['TURN_CANCELLED','SESSION_OUTCOME_UNKNOWN','EXECUTION_FAILED']) {
      assert.equal(publicError({code:other,details:{causeCode}}).details,undefined);
      assert.equal(validFailureDetails(other,{causeCode}),false);
    }
  }
});
