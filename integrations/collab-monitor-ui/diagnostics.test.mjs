import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIGURATION_CAUSE_CODES, CONFIGURATION_PHASES, ERROR_CODES } from '../collab-core/error-codes.mjs';
import { summarizeSnapshot } from '../collab-core/observation-details.mjs';
import { observationPresentation } from './runtime.mjs';
import { alertReceipts } from './app.mjs';

function display(code, language, state = 'failed', details) {
  const error = { code, message:'PRIVATE_ERROR', stack:'PRIVATE_TRACE', details };
  const snapshot = summarizeSnapshot({job:{state},result:{error}});
  return observationPresentation(state, snapshot, false, language);
}

test('every public error has a readable cause and next step in each language', () => {
  for (const code of ERROR_CODES) {
    for (const language of ['zh','en']) {
      const view = display(code, language);
      assert.equal(view.warning, true, code);
      assert.ok(view.technical.includes(code), code);
      assert.ok(view.summary.includes(view.latest), code);
      assert.doesNotMatch(JSON.stringify(view), /PRIVATE|undefined|未记录可用|No usable/, code);
      assert.match(view.summary, language === 'zh' ? /。请/ : /\. (Check|Review)/, code);
      assert.ok(!view.summary.includes(code), code);
    }
  }
  const stale = display('RUNTIME_MODULE_MISMATCH', 'zh');
  assert.match(stale.summary, /加载运行环境.*协作模块接口不兼容.*不同版本.*核对原任务.*协作结束后.*重新加载发起端/);
  const legacy = display('EXECUTION_FAILED','zh');
  assert.match(legacy.summary, /具体失败原因未保存.*核对原任务/);
  assert.doesNotMatch(legacy.summary, /加载|启动|配置|权限/);
});

test('DSH selection denial directs users to model configuration, not workspace authorization', () => {
  const zh = display('DSH_ACP_MODEL_NOT_ALLOWED', 'zh').summary;
  assert.match(zh, /会话配置 · 指定的 DSH 模型或推理强度不在已批准列表内。请核对可用模型/);
  assert.doesNotMatch(zh, /工作区|授权|权限/);
  const en = display('DSH_ACP_MODEL_NOT_ALLOWED', 'en').summary;
  assert.match(en, /Session configuration.*reasoning effort is not in the approved list\. Check the requested model/);
  assert.doesNotMatch(en, /workspace|authorization|permission/i);
});

test('a model rejected by the executor keeps its stage distinct from model selection', () => {
  const direct = display('MODEL_UNSUPPORTED','zh');
  assert.match(direct.summary, /任务失败 · 任务执行 · 指定模型不受支持/);
  assert.doesNotMatch(direct.summary, /配置|设置模型/);
  for (const causeCode of ['REQUESTED_MODEL_UNSUPPORTED', 'ACP_MODEL_UNSUPPORTED']) {
    const setup = display('CONFIGURATION_FAILED','zh','failed',{phase:'configure_model',causeCode});
    assert.match(setup.summary, /任务失败 · 设置模型 · 指定模型不受支持/);
    assert.doesNotMatch(setup.summary, /任务执行/);
  }
});

test('an uncertain session shows the public cause and warns against resubmitting first', () => {
  for (const [causeCode, label, advice] of [['SESSION_JOURNAL_WRITE_FAILED','会话日志写入失败','可用空间'],['AUTH_REQUIRED','需要登录','登录状态'],['OUTPUT_LIMIT','输出达到限制','对话历史']]) {
    const details = {phase:'verify',causeCode};
    const view = display('SESSION_OUTCOME_UNKNOWN','zh','unknown',details);
    assert.ok(view.latest.includes(label));
    assert.match(view.summary, /^执行结果未知.*核对原任务.*避免重复派发/);
    assert.ok(view.summary.indexOf(advice)>view.summary.indexOf('避免重复派发'));
    assert.doesNotMatch(view.summary, /配置|任务失败/);
    assert.equal(view.technical, '任务错误码：SESSION_OUTCOME_UNKNOWN\n原因码：'+causeCode);
    const en = display('SESSION_OUTCOME_UNKNOWN','en','unknown',details);
    assert.match(en.summary, /Outcome unknown.*Check the original task ID before sending another request/);
    if(causeCode==='SESSION_JOURNAL_WRITE_FAILED'){
      assert.match(en.summary,/Saving the session journal.*could not be written.*free space/);
      assert.match(view.summary,/保存会话记录.*会话日志写入失败/);
    } else assert.equal(en.latest, display(causeCode,'en').latest);
  }
});

test('Windows refusal categories retain the interrupted turn and earlier changes warning', () => {
  for (const [causeCode, zh, en] of [['WINDOWS_TEMP_DENIED','临时目录','temporary directory'],
    ['WINDOWS_PROCESS_DENIED','进程','process'],['WINDOWS_PIPE_DENIED','管道','pipe']]) {
    for (const [language, label] of [['zh', zh], ['en', en]]) {
      const view = display('TURN_CANCELLED_AFTER_DENIAL',language,'failed',{causeCode});
      assert.ok(view.latest.includes(label));
      assert.match(view.summary, language==='zh' ? /任务执行.*中止.*修改可能保留/ : /Execution.*stopped.*changes may remain/i);
      assert.ok(view.technical.includes(causeCode));
      assert.doesNotMatch(view.summary,/配置|提权|administrator|PRIVATE/i);
    }
  }
});

test('configuration stages and causes are public labels, distinct from the turn outcome', () => {
  for (const causeCode of CONFIGURATION_CAUSE_CODES) {
    const view = display('CONFIGURATION_OUTCOME_UNKNOWN','en','unknown',{phase:'configure_effort',causeCode});
    assert.match(view.summary, /^Outcome unknown · Reasoning effort/);
    assert.ok(view.technical.includes('Cause code: '+causeCode));
    assert.doesNotMatch(view.summary, /Task failed|PRIVATE|undefined/);
    if (causeCode !== 'UNKNOWN' && causeCode !== 'CONFIGURATION_OUTCOME_UNKNOWN')
      assert.notEqual(view.latest, display('CONFIGURATION_OUTCOME_UNKNOWN','en','unknown').latest, String(causeCode));
  }
  const labels = CONFIGURATION_PHASES.map(phase=>display('CONFIGURATION_FAILED','zh','failed',{phase,causeCode:-32602}).summary);
  assert.equal(new Set(labels).size, CONFIGURATION_PHASES.length);
  assert.ok(labels.every(text=>text.includes('执行端拒绝了配置参数')));
  const details = {schemaVersion:1,failureCode:'CONFIGURATION_FAILED',failurePhase:'constructor',failureCauseCode:'-32602',message:'PRIVATE'};
  const invalid = observationPresentation('failed',details);
  assert.doesNotMatch(JSON.stringify(invalid), /constructor|PRIVATE|-32602|拒绝了配置参数/);
  const unrelated = {...details,failureCode:'EXECUTION_FAILED',failurePhase:'persist',failureCauseCode:'ENOSPC'};
  assert.doesNotMatch(JSON.stringify(observationPresentation('failed',unrelated)), /保存配置|ENOSPC|空间不足/);
  for(const state of ['completed','running','cancelled']) assert.equal(observationPresentation(state,unrelated).summary,'');
});

test('read receipts distinguish changed configuration evidence and only store public codes', () => {
  const values = new Map();
  const receipts = alertReceipts({localStorage:{getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}});
  const job = {state:'failed',jobId:'demo',observationDetails:{schemaVersion:1,failureCode:'CONFIGURATION_FAILED',failurePhase:'persist',failureCauseCode:'EIO'}};
  receipts.toggle(job);
  assert.equal(receipts.isRead(job),true);
  job.observationDetails.failureCauseCode='ENOSPC';
  assert.equal(receipts.isRead(job),false);
  job.observationDetails.failurePhase='PRIVATE_PHASE';
  job.observationDetails.failureCauseCode='PRIVATE_CAUSE';
  receipts.toggle(job);
  assert.doesNotMatch(values.get('agent-collaboration:read:demo'),/PRIVATE/);
});
