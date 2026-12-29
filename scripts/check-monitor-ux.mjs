// Run the inline UI in an isolated browser. Replace only the host connection.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildMonitorHtml } from './build-monitor-client.mjs';
import { publicExecutionSelection } from '../integrations/collab-core/projection.mjs';
import { summarizeSnapshot, WINDOWS_GRANT_WARNING } from '../integrations/collab-core/observation-details.mjs';

const replies = ['发现问题，请核对库存。\n[REVIEW:FINDINGS]', '缺少测试记录。\n[REVIEW:INSUFFICIENT]', '已整理付款记录。']
  .map(answer => ({ answer, details: summarizeSnapshot({job:{state:'completed'},result:{answer}}) }));
const diagnosis=(code,state='failed',details)=>({state,observationDetails:summarizeSnapshot({job:{state},
  result:{error:{code,details,message:'PRIVATE_DIAGNOSTIC'}}})});
function completedGrant(answer) {
  const job={sourceBackend:'codex',backend:'dsh',transport:'acp',state:'completed'};
  return {...job,observationDetails:summarizeSnapshot({job,result:{answer,warnings:[WINDOWS_GRANT_WARNING]}})};
}
const diagnostics = {
  unknown:diagnosis('CONFIGURATION_OUTCOME_UNKNOWN','unknown',{phase:'configure_model',causeCode:'REQUESTED_MODEL_UNSUPPORTED'}),
  generic:diagnosis('EXECUTION_FAILED'),
  mismatch:diagnosis('RUNTIME_MODULE_MISMATCH'),
  interrupted:diagnosis('TURN_CANCELLED_AFTER_DENIAL'),
  denied:diagnosis('TURN_CANCELLED_AFTER_DENIAL','failed',{causeCode:'WINDOWS_PIPE_DENIED'}),
  journal:diagnosis('SESSION_OUTCOME_UNKNOWN','unknown',{causeCode:'SESSION_JOURNAL_WRITE_FAILED'}),
  cleanup:diagnosis('CLEANUP_FAILED','unknown'),
  auth:diagnosis('SESSION_OUTCOME_UNKNOWN','unknown',{causeCode:'AUTH_REQUIRED'}),
  rejectedKey:diagnosis('AUTHENTICATION_FAILED','unknown'),
  limit:diagnosis('SESSION_OUTCOME_UNKNOWN','unknown',{causeCode:'OUTPUT_LIMIT'}),
  model:diagnosis('MODEL_UNSUPPORTED'),
  grant:diagnosis('WINDOWS_WORKSPACE_GRANT_DENIED'),
  completed:completedGrant(replies[2].answer),
};

// Serialized into the monitor module. All jobs and both paging APIs are local.
async function exercise(host, stop, width, replies, diagnostics, reported) {
  const failures = [];
  const check = (ok, message) => { if (!ok) failures.push(message); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  const dsh = host === 'dsh';
  const dual = width === 720;
  const cwd = '/demo/creator-desk';
  const jobs = ['订单', '库存', '付款', '库存', '订单'].map((suffix, i) => ({
    jobId: 'demo-' + i, session: '商城版本发布前的回归测试与修复-' + suffix, channelId: suffix,
    cwd, sourceBackend: host, backend: (stop==='live'||stop==='model')&&!dsh ? 'dsh' : host === 'codex' ? 'antigravity' : 'codex', transport: 'acp',
    state: ['running', 'failed', 'completed', 'completed', 'completed'][i],
    turnModels: {sender:{model:'demo-sender',reasoningEffort:'high'},...((stop==='live'||stop==='model')&&i===0
      ? {requested:{reasoningEffort:'high'}} : {reported:{model:'demo-worker',reasoningEffort:'medium'}})},
    createdAt: '2026-01-01T08:0' + (4-i) + ':00Z',
    ...(i === 1 && { observationDetails: { schemaVersion: 1, failureCode: 'PERMISSION_DENIED' } }),
  }));
  if(stop==='selection')jobs[1].state='running';
  if(stop==='editing'){
    for(let i=5;i<85;i++)jobs.push({...jobs[2],jobId:'demo-'+i,channelId:'session-'+i,session:'商城回归-'+i});
  }
  if(stop==='replies'){
    jobs.length=replies.length;
    jobs.forEach((j,i)=>Object.assign(j,{state:'completed',observationDetails:replies[i].details}));
  }
  if(stop==='roundalert')Object.assign(jobs[3],diagnostics.generic);
  const longTools=stop==='toolalert'||stop==='toolreading';
  const failure=longTools?diagnostics.mismatch:stop.startsWith('settlement')?diagnostics.journal:
    {diagnostic:diagnostics.unknown,causes:diagnostics.denied,grant:diagnostics.grant}[stop];
  if(failure){
    jobs.length=1;
    Object.assign(jobs[0],failure);
  }
  const body = Array.from({ length: 50 }, (_, i) =>
    '记录 ' + i + ' · 核对订单数量、支付状态和库存变动，确认退款后可以重新下单。').join('\n\n');
  function page({ jobId, afterSeq }, chat) {
    const { createdAt:occurredAt, state } = jobs.find(j => j.jobId === jobId);
    const report = stop==='replies' ? replies[jobs.findIndex(j=>j.jobId===jobId)].answer :
      state === 'running'||stop==='toolreading' ? body : state === 'failed' ? '无法读取仓库记录。' : '测试通过，已核对发货数量和退款记录。';
    const records = [
      { kind: 'message.completed', actor: {role:'user'}, payload: {text:'请核对回归测试结果。'} },
      { kind: 'message.delta', actor: {role:'assistant'}, payload: {text:'我先查看测试记录。'} },
      ...Array.from({length:longTools?33:1},(_,n)=>({
        kind:'tool.completed',toolCallId:'read-'+n,payload:{toolKind:'read',status:'completed'}
      })),
      { kind: 'message.delta', actor: {role:'assistant'}, payload: {text:report} },
      ...Array.from({length:stop==='longalert'&&state==='failed'?68:0},(_,n)=>({
        kind:'message.delta',actor:{role:'assistant'},payload:{text:'\n\n检查报告 '+n+'：已完成各类型的测试并生成报告。'}
      })),
    ].map((event,i) => ({ ...event, jobId, occurredAt, seq:i+1, visibility:'public' }));
    if(stop==='diagnostic'||stop==='causes'||stop.startsWith('settlement'))records.length=1;
    const batch = records.slice(afterSeq, afterSeq + (stop==='longalert'||longTools?50:2));
    const nextSeq = afterSeq + batch.length;
    const isTool = e => e.kind.startsWith('tool.');
    return { nextSeq, hasMore: nextSeq < records.length,
      events: dsh ? batch.filter(e => isTool(e) !== chat) : batch,
      ...(chat && { tools:batch.filter(isTool) }) };
  }
  let root = document.querySelector('#monitor');
  if (dsh) {
    const shadow = root.attachShadow({mode:'open'});
    root = document.createElement('div');
    shadow.append(document.querySelector('style').cloneNode(true), root);
  }
  // Chrome's virtual timer can advance without painting a frame. Deliver
  // host resize notifications after setting the iframe's real CSS dimensions.
  const observers=new Set();
  window.ResizeObserver=class extends window.ResizeObserver {
    constructor(fn){super(fn);this.notify=fn}
    observe(el){super.observe(el);observers.add(this)}
    disconnect(){super.disconnect();observers.delete(this)}
  };
  function resize(width,height=660){
    frameElement.width=width;
    frameElement.height=height;
    for(const observer of observers)observer.notify();
  }
  const controller=mountMonitor(root, { project:cwd, theme:host==='antigravity'||stop==='narrow' ? 'dark' : 'light', list:async () => ({ jobs }),
    events:args => page(args, false), ...(dsh && { conversation:args => page(args, true) }) });
  const one = selector => root.querySelector(selector);
  const all = selector => [...root.querySelectorAll(selector)];
  function hit(el) {
    if (!el || el.disabled) return false;
    const {x,y,width,height} = el.getBoundingClientRect();
    return width > 0 && height > 0 && el.contains(root.getRootNode().elementFromPoint(x+width/2,y+height/2));
  }
  function click(selector) {
    const button = one(selector);
    if (!hit(button)) throw new Error('无法点击 ' + selector);
    button.click();
  }
  await settle();
  check(innerWidth === width && innerHeight === 660, '测试视口尺寸异常');
  const scroll=one('.scroll');
  const passage=()=>all('.md p').find(p=>p.textContent.startsWith('记录 25 '));
  function readAt(el){
    scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:-100}));
    el.scrollIntoView({block:'center'});
    scroll.dispatchEvent(new Event('scroll'));
  }
  if(stop==='roundalert'){
    click('[aria-label="1 项需关注"]');await settle();
    const summary=one('.evidence summary');
    check(hit(summary)&&summary.innerText.includes('权限'),'未打开第二轮故障');
    summary.focus();
    click('[aria-label="标为已读"]');
    controller.refresh();await settle();
    const row=one('.rows .row'), notice=one('.notice');
    check(hit(row)&&row.dataset.key===jobs[3].jobId&&row.getAttribute('aria-pressed')==='false'&&
      row.innerText.includes('第 1 轮')&&row.innerText.includes('具体失败原因未保存'),'同会话第一轮未读提醒被误选或消失');
    check(hit(notice)&&notice.innerText.includes('保留')&&hit(one('[aria-label="恢复提醒"]'))&&
      one('.turn-picker').innerText.includes('2 / 2')&&hit(summary)&&summary.innerText.includes('权限'),
      '确认已聚焦的第二轮后，应保留详情并解释为何与列表不同');
    check(one('.evidence p').getBoundingClientRect().bottom<=one('.jump').getBoundingClientRect().top,
      '保留提示导致跳转按钮遮挡了错误码');
    return failures;
  }
  if(longTools){
    click('[aria-label="1 项需关注"]');await settle();
    if(stop==='toolreading'){
      readAt(passage());
      controller.refresh();await settle();
      check(hit(passage())&&hit(one('.jump')),'目录轮询时未保留对话阅读位置');
    }
    click('[aria-label="执行"]');await settle();
    const activity=()=>all('.activity summary');
    const diagnostic=()=>hit(one('.evidence summary'))&&one('.evidence summary').innerText.includes('模块接口不兼容');
    check(activity().length===33&&diagnostic(),'首次打开执行页时未定位长活动列表后的异常诊断');
    readAt(activity()[14]);
    const top=scroll.scrollTop;
    click('[aria-label="对话"]');await settle();
    check(stop==='toolreading'?hit(passage()):diagnostic(),'返回对话未恢复原阅读位置');
    click('[aria-label="执行"]');await settle();
    check(hit(activity()[14])&&Math.abs(scroll.scrollTop-top)<2,'返回执行页时丢失正在回看的活动');
    if(failures.length)return failures;
    click('.jump');
    check(diagnostic(),'跳到最新未返回异常诊断');
    return failures;
  }
  if(stop==='grant'){
    click('[aria-label="1 项需关注"]');await settle();
    for(const [entry,label] of [[diagnostics.grant,'失败'],[diagnostics.completed,'已完成']]){
      jobs[0]={...jobs[0],...entry};
      controller.refresh();await settle();
      const latest=one('.rows .diagnostic');
      const grid=one('.grid').getBoundingClientRect();
      check(hit(latest)&&latest.innerText.includes('Windows')&&latest.innerText.includes('至少一条命令未启动')&&
        latest.scrollWidth<=latest.clientWidth&&latest.scrollHeight<=latest.clientHeight&&
        latest.getBoundingClientRect().bottom<=grid.bottom&&hit(one('.handle')),label+'时窄栏授权警示缺失或被截断');
      check(one('.rows .row')?.innerText.includes(label)&&one('.badge').innerText.includes(label),label+'状态被授权警示覆盖');
    }
    return failures;
  }
  if(stop.startsWith('settlement')){
    click('[aria-label="1 项需关注"]');await settle();
    const cases=stop.startsWith('settlementAuth')?
      [[diagnostics.rejectedKey,'身份验证','执行端身份验证失败','登录状态','AUTHENTICATION_FAILED']]:
      [[diagnostics.cleanup,'结束清理','未能确认执行环境已清理','执行进程','CLEANUP_FAILED'],
      [diagnostics.journal,'保存会话记录','会话日志写入失败','可用空间','SESSION_JOURNAL_WRITE_FAILED']];
    if(width>500)cases.reverse();
    for(const [entry,stage,reason,action,code] of cases){
      jobs[0]={...jobs[0],...entry};
      controller.refresh();await settle();
      const latest=one('.rows .diagnostic');
      check(hit(latest)&&latest.innerText.includes(reason)&&latest.scrollWidth<=latest.clientWidth,code+' 总览未完整显示具体原因');
      for(const tab of ['对话','结果','执行']){
        click('[aria-label="'+tab+'"]');await settle();
        const panel=one('.evidence.fault'),text=panel.innerText;
        check(hit(panel.querySelector('summary'))&&panel.scrollWidth<=panel.clientWidth&&
          [stage,reason,action,code,'执行结果未知','避免重复派发'].every(x=>text.includes(x))&&
          !/任务失败|配置|PRIVATE/.test(text),tab+'丢失阶段、原因或行动提示 '+code);
      }
    }
    return failures;
  }
  if(stop==='causes'){
    click('[aria-label="1 项需关注"]');await settle();
    const details=()=>one('.evidence.fault').innerText;
    check(/任务执行.*Windows.*管道.*中止.*修改可能保留/.test(details())&&details().includes('WINDOWS_PIPE_DENIED'),
      '执行端中止后缺少 Windows 管道拒绝说明');
    for(const [entry,label,code] of [[diagnostics.limit,'输出达到限制','OUTPUT_LIMIT'],[diagnostics.auth,'需要登录','AUTH_REQUIRED']]){
      jobs[0]={...jobs[0],...entry};
      controller.refresh();await settle();
      const latest=one('.rows .diagnostic');
      check(hit(latest)&&latest.innerText.includes(label)&&hit(one('.evidence summary'))&&details().includes(label)&&
        /执行结果未知.*核对原任务.*避免重复派发/.test(details())&&details().includes('SESSION_OUTCOME_UNKNOWN')&&
        details().includes(code)&&!/任务失败|配置|PRIVATE/.test(details()),code+' 未保留未知状态、具体原因或核对原任务建议');
    }
    return failures;
  }
  if(stop==='diagnostic'){
    click('[aria-label="1 项需关注"]');
    await settle();
    const notice=()=>one('.evidence.fault');
    check(hit(one('.evidence summary'))&&notice().innerText.includes('执行结果未知 · 设置模型')&&
      notice().innerText.includes('指定模型不受支持')&&notice().innerText.includes('REQUESTED_MODEL_UNSUPPORTED')&&
      !notice().innerText.includes('任务失败'),'配置结果未知时流程、原因或状态错误');
    check(/核对原任务.*避免重复派发.*可用模型/.test(notice().querySelector('summary').innerText),
      '未知结果应先核对原任务避免重复派发，再给出具体配置建议');
    for(const entry of [diagnostics.generic,diagnostics.model,diagnostics.interrupted,diagnostics.mismatch]){
      jobs[0]={...jobs[0],...entry};
      controller.refresh();await settle();
      if(entry===diagnostics.model){
        check(hit(one('.evidence summary'))&&notice().innerText.includes('任务执行 · 指定模型不受支持')&&
          notice().innerText.includes('MODEL_UNSUPPORTED')&&!/配置|设置模型/.test(notice().innerText),
          '执行端拒绝模型被误归为设置模型失败');
      }
      if(entry===diagnostics.interrupted){
        check(hit(one('.evidence summary')) && notice().innerText.includes('任务执行') &&
          notice().innerText.includes('操作被拒绝') && !notice().innerText.includes('核验配置') &&
          notice().innerText.includes('TURN_CANCELLED_AFTER_DENIAL'),'执行阶段中止被误归为配置失败');
      }
      if(entry.observationDetails.failureCode==='EXECUTION_FAILED'){
        check(notice().innerText.includes('具体失败原因未保存')&&!notice().innerText.includes('设置模型'),'旧记录误用本轮之外的故障阶段');
      }
    }
    const latest=one('.rows .diagnostic');
    check(hit(latest)&&latest.innerText.includes('模块接口不兼容')&&latest.scrollWidth<=latest.clientWidth,'窄栏最新记录未完整展示失败原因');
    for(const tab of ['对话','执行','结果']){
      click('[aria-label="'+tab+'"]');await settle();
      const evidence=notice();
      check(hit(evidence.querySelector('summary'))&&hit(evidence.querySelector('p'))&&
        evidence.innerText.includes('加载运行环境')&&evidence.innerText.includes('核对原任务')&&
        evidence.innerText.includes('重新加载发起端')&&evidence.innerText.includes('RUNTIME_MODULE_MISMATCH')&&
        evidence.scrollWidth<=evidence.clientWidth&&!root.textContent.includes('PRIVATE_DIAGNOSTIC'),tab+'缺少可见的诊断或错误码');
    }
    return failures;
  }
  if(stop==='replies'){
    const badges=all('.badge');
    check(badges.length===3&&badges.every(b=>hit(b)&&b.classList.contains('ok')&&b.innerText==='已完成')&&
      one('.attention').hidden&&!one('.evidence.fault'),'正文改变了执行状态或触发提醒');
    const marker='[REVIEW:FINDINGS]';
    check(one('.log').innerText.includes(marker),'排版隐藏了消息末行');
    click('[aria-label="查看原文"]');
    check(one('.log').innerText.includes(replies[0].answer),'原文未保留完整消息');
    click('[aria-label="返回排版"]');
    return failures;
  }
  if(stop==='live'||stop==='model'){
    const model=()=>[...one('.log').querySelectorAll('.message:not(.sent) .model-info')].at(-1);
    readAt(model());
    const top=scroll.scrollTop;
    check(hit(model())&&model().innerText.includes('模型待回报'),'缺少本轮模型等待状态');
    jobs[0]={...jobs[0],turnModels:{...jobs[0].turnModels,reported}};
    controller.refresh();await settle();
    check(model().innerText==='gpt-6.3-astra · high'&&hit(model())&&Math.abs(scroll.scrollTop-top)<2,'上滚阅读时未原位更新模型');
    check(!one('.jump').innerText.includes('有新内容'),'仅补齐模型被当成新消息');
    if(stop==='model')return failures;
    click('.jump');
    click('[aria-label="结果"]');
    click('[aria-label="暂停更新"]');
    check(hit(one('[aria-label="返回对话"]')),'暂停后仍承诺跳到最新');
    jobs[0]={...jobs[0],state:'completed'};
    controller.refresh();await settle();
    check(one('.badge').innerText==='已完成'&&!one('.loader').innerText.includes('仍在执行')&&
      one('.loader').innerText.includes('恢复')&&hit(one('.jump'))&&!hit(one('[aria-label="查看最新对话"]')),'暂停时结果与任务终态不符');
    return failures;
  }
  if(stop==='longalert'){
    click('[aria-label="1 项需关注"]');
    await settle();
    check(one('.log').innerText.includes('检查报告 67')&&hit(one('.evidence summary')),'分页结束后异常摘要移出视口');
    return failures;
  }
  if(stop==='layout'){
    readAt(passage());await settle();
    check(hit(passage()),'未定位至第二轮中部');
    click('[aria-label="任务总览"]');await settle();
    check(hit(passage()),'从并排切换到总览后丢失段落');
    click('[aria-label="并排监控"]');await settle();
    check(hit(passage()),'从总览切回并排后丢失段落');
    for(const w of [380,710,380]){
      resize(w);await settle();
      check(hit(passage()),'调整宽度后丢失段落 '+w);
    }
    return failures;
  }
  if(stop==='editing'){
    click('[aria-label="任务总览"]');
    const query=one('.query-box input');
    const type=value=>{query.value=value;query.dispatchEvent(new Event('input'))};
    type('商城');
    for(let i=0;i<5;i++)one('.handle').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp'}));
    check(all('.rows .row').length===83&&hit(one('.handle'))&&one('.grid').scrollHeight>one('.grid').clientHeight,
      '长列表挤出详情或分隔条');
    resize(380);await settle();
    query.focus();type('');await settle();
    check(hit(query)&&root.getRootNode().activeElement===query,'删空筛选词后无法继续输入');
    type('商城');
    for(const height of [660,420,660]){
      resize(380,height);await settle();
      check(hit(one('.rows .row'))&&hit(one('.handle'))&&one('.grid').clientHeight>=one('.rows .row').offsetHeight,
        '调小列表后看不到完整首行或分隔条 '+height);
    }
    return failures;
  }
  check(all('.tool-break').length === (dual?4:5), '多轮的分页工具活动不完整');
  check(one('.turn-picker')?.textContent.includes('2 / 2') && one('.log').innerText.includes('demo-worker · medium'),
    '当前轮次或模型与推理强度丢失');
  const tabs = all('.tabs').map(el => el.getBoundingClientRect().top);
  check(tabs.length === (dual?2:3) && Math.max(...tabs) - Math.min(...tabs) < 1, '并排标签未对齐');
  function suffixVisible(title) {
    // Ellipsis may cover the last characters even when the span is clickable.
    const suffix = title.querySelector('.task-title span:last-child');
    const range = document.createRange();
    range.setStart(suffix.firstChild, suffix.textContent.length - 2);
    range.setEnd(suffix.firstChild, suffix.textContent.length);
    const box = suffix.getBoundingClientRect(), text = range.getBoundingClientRect();
    return hit(suffix) && text.left >= box.left-1 && text.right <= box.right+1;
  }
  for (const [i, title] of all('.choose').entries()) {
    check(title.title === jobs[i].session && suffixVisible(title),'栏标题后缀不可见 ' + title.title);
  }
  if(stop==='selection'){
    const mid=()=>all('.panel')[1], tool=()=>mid().querySelector('.tools button:last-child');
    const checkPin=(fixed,step)=>check(hit(tool())&&tool().dataset.glyph===(fixed?'PinOff':'Pin')
      &&tool().getAttribute('aria-pressed')===String(fixed),step+' 图钉状态错误');
    mid().querySelector('.turn-picker').click();
    click('.results .option[aria-pressed="false"]');
    controller.refresh();await settle();
    checkPin(false,'手选历史轮');
    check(mid().querySelector('.turn-picker').innerText.includes('1 / 2')&&!hit(mid().querySelector('.selection-hint')),'刷新抢回手选轮次或误提示固定');
    mid().querySelector('.turn-picker').click();
    click('.results .option[aria-pressed="false"]');await settle();
    const panel=mid(), scroller=panel.querySelector('.scroll');
    checkPin(false,'初始');
    const paragraph=[...panel.querySelectorAll('.md p')].find(p=>p.textContent.startsWith('记录 25 '));
    paragraph.scrollIntoView({block:'center'});scroller.dispatchEvent(new Event('scroll'));
    controller.refresh();await settle();
    checkPin(false,'回看后刷新');
    const hint=()=>mid().querySelector('.selection-hint');
    check(hit(paragraph)&&hit(hint())&&hint().innerText.includes('恢复'),'中栏回看缺少原段落或恢复入口');
    const tops=all('.scroll').map(el=>el.getBoundingClientRect().top);
    check(Math.max(...tops)-Math.min(...tops)<1,'并排正文起点错位 '+tops);
    tool().click();checkPin(true,'阅读中固定');
    check(hit(hint())&&hint().innerText.includes('取消固定'),'无法明确解除固定');
    tool().click();checkPin(false,'取消固定');
    panel.querySelector('.jump').click();
    scroller.dispatchEvent(new KeyboardEvent('keydown',{key:'PageUp'}));
    paragraph.scrollIntoView({block:'center'});scroller.dispatchEvent(new Event('scroll'));
    checkPin(false,'键盘回看');
    check(hit(hint())&&hint().innerText.includes('恢复')&&hit(paragraph),'键盘回看应保留原文与恢复入口');
    return failures;
  }
  if (stop === 'board') return failures;
  if (stop === 'lookup') {
    resize(355);
    click('[aria-label="搜索任务"]');
    check(hit(one('.search-range button')) && all('.task-option').length===3 &&
      all('.task-option').every(suffixVisible),'侧栏搜索缺少范围或标题后缀');
    return failures;
  }
  if (stop === 'focus' || stop === 'search') {
    readAt(passage());
    check(hit(passage()) && hit(one('.jump')), '未进入历史阅读');
    click('[aria-label="专注阅读"]');
    await settle();
    check(root.classList.contains('focus') && hit(passage()), '专注阅读丢失原段落');
    if (stop === 'focus') return failures;
    root.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
    await settle();
    check(!root.classList.contains('focus') && hit(passage()), '退出专注阅读丢失原段落');
    click('.jump');
    check(hit(one('.selection-hint')) && one('.selection-hint').innerText.includes('恢复'), '缺少恢复自动选任务的文字入口');
    click('.selection-hint');
    check(!hit(one('.selection-hint')), '无法恢复自动选任务');
    click('[aria-label="结果"]');
    check(one('.loader').innerText.includes('执行') && hit(one('[aria-label="查看最新对话"]')), '执行中缺少结果页引导');
    click('[aria-label="搜索任务"]');
    check(hit(one('[aria-label="在全部项目中搜索"]')), '缺少跨项目搜索入口');
    return failures;
  }
  if (dual) {
    const name = one('.project span');
    check(hit(name) && name.scrollWidth<=name.clientWidth,'双栏项目名不可见 '+name.scrollWidth+'/'+name.clientWidth);
    click('[aria-label="结果"]');
    check(hit(one('.loader')) && one('.loader').innerText.includes('执行'), '双栏执行中缺少引导');
    if (stop === 'result') return failures;
    click('[aria-label="查看最新对话"]');
    const chat=one('.scroll');
    check(chat.scrollHeight-chat.clientHeight-chat.scrollTop<2,'未返回最新对话');
    click('[aria-label="执行"]');
    await settle();
    check(hit(one('.activity summary')) && /#3 .*\d\d:\d\d:\d\d/.test(one('.activity summary').textContent),'执行摘要缺少次序或秒数');
    if (stop === 'activity') return failures;
    click('[aria-label="对话"]');
    click('[aria-label="任务总览"]');
    const query = one('input[aria-label="筛选当前列表"]');
    check(innerWidth === 720 && hit(query), '720 宽筛选框不可用');
    query.value = '订单';
    query.dispatchEvent(new Event('input'));
    resize(380);
    await settle();
    check(innerWidth === 380 && hit(query) && all('.rows .row').length === 1, '窄屏丢失活动筛选');
    check(hit(one('.attention span')) && one('.attention').innerText.includes('筛选前') &&
      one('.categories').innerText.includes('匹配 1'), '筛选时计数范围不明确');
    if (stop === 'narrow') return failures;
    click('[aria-label="清除筛选条件"]');
    check(!query.value && all('.rows .row').length === 3, '清除后未恢复所有会话');
    return failures;
  }
  if (stop==='clear'||stop==='small') {
    resize(355);
    await settle();
  }
  click('[aria-label="1 项需关注"]');
  await settle();
  const summary = one('.evidence summary');
  check(one('.turn-picker')?.textContent.includes('2 / 2') && hit(summary) &&
    summary.textContent.includes('权限'), '第 2 轮故障摘要不可见');
  if (stop === 'alert'||stop==='small') return failures;
  click('[aria-label="标为已读"]');
  await settle();
  const clear = '[aria-label="清除筛选"]';
  check(all(clear).filter(hit).length === 1 && all('.empty').filter(hit).length === 1 &&
    !all('.rows .row').length, '已读空态应有一个可点击的清除筛选按钮');
  if (stop === 'empty') return failures;
  click(clear);
  check(all('.rows .row').length === 3, '已读空态无法恢复列表');
  check(hit(one('.evidence summary')) && hit(one('[aria-label="恢复提醒"]')), '恢复列表后丢失异常轮次或撤销入口');
  return failures;
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--screenshots')) {
  throw new Error('Usage: node scripts/check-monitor-ux.mjs [--screenshots <dir>]');
}
const shots = args[1] && resolve(args[1]);
const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
const browser = process.env.MONITOR_CHROME || ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
  .flatMap(file => roots.map(base => join(base, file))).find(file => existsSync(file));
if (!browser) throw new Error('Set MONITOR_CHROME to a Chrome or Edge executable.');
const html = await buildMonitorHtml();
const dir = await mkdtemp(join(tmpdir(),'monitor-ux-'));
try {
  if (shots) await mkdir(shots, {recursive:true});
  const cases = [['codex','search'], ['antigravity','clear',980,355], ['dsh','filter',720,380],
    ['antigravity','lookup',980,355], ['dsh','empty']];
  for(const host of ['codex','antigravity','dsh']){
    cases.push([host,'settlementAuth',355],[host,'settlementAuthWide',980]);
    cases.push([host,'settlement',355],[host,'settlementWide',980],[host,'diagnostic',355],[host,'causes',355],[host,'roundalert',355],[host,'toolalert',355],[host,'toolreading',355],[host,'grant',355],
      [host,'selection'],[host,'replies'],[host,'live',380],[host,'longalert',355],[host,'layout',980,380],[host,'editing',720,380]);
  }
  if (shots) cases.push(['codex','board'], ['codex','focus'], ['codex','model',380], ['dsh','model',380], ['antigravity','model',380], ['antigravity','alert'], ['antigravity','small',980,355],
    ['dsh','narrow',720,380], ['dsh','result',720], ['dsh','activity',720]);
  for (const [host, stop, width=980, finalWidth=width] of cases) {
    const name = host + '-' + stop;
    const file = join(dir, name + '.html');
    const reported = publicExecutionSelection(host === 'dsh' ? 'codex' : 'dsh', {
      model:host === 'dsh' ? 'gpt-6.3-astra' : '["private-route","gpt-6.3-astra"]', reasoningEffort:'high'
    });
    const run = `(${exercise})('${host}', '${stop}', ${width}, ${JSON.stringify(replies)}, ${JSON.stringify(diagnostics)}, ${JSON.stringify(reported)})
      .catch(error => [error.message])
      .then(errors => parent.document.body.dataset.result = encodeURIComponent(JSON.stringify(errors)));`;
    // Chrome's outer window includes platform-dependent decorations.
    const srcdoc = html.replace('\nstartMonitor();\n', () => run).replaceAll('&','&amp;').replaceAll('"','&quot;');
    await writeFile(file, `<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe
      width="${width}" height="660" style="border:none;display:block" srcdoc="${srcdoc}"></iframe>`);
    const dom = execFileSync(browser, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-extensions', '--disable-component-update', '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND', '--user-data-dir=' + join(dir,name),
      '--virtual-time-budget=2400', '--dump-dom', '--force-device-scale-factor=1', '--hide-scrollbars',
      '--window-size=' + finalWidth + ',660',
      ...(shots ? ['--screenshot=' + join(shots, name + '.png')] : []), pathToFileURL(file).href],
    {encoding:'utf8', windowsHide:true, timeout:20000, maxBuffer:4*1024*1024});
    const result = dom.match(/<body [^>]*data-result="([^"]+)"/)?.[1];
    const failures = result ? JSON.parse(decodeURIComponent(result)) : ['浏览器未返回验收结果'];
    if (failures.length) process.exitCode = 1;
    console.log(name, failures.length ? failures.join(' / ') : 'OK');
  }
} finally {
  await rm(dir, { recursive:true, force:true, maxRetries:5 });
}
