import { createBoard, watchBoard, columnCapacity, resultSource, accessLost } from './board.mjs';
import { healthCopy, healthText, workspaceSnapshot, workspaceChecks, jobLabel, observationPresentation, activityRows, latestTool, observationGap, safeText, nearBottom, isActiveJob } from './runtime.mjs';
import { backendLabel, jobDetailFields, jobDirection, needsAttention, alertReceipts, reconcileNodes, setText, toolCardSummary, timelineKey, timelineUpdate, jobOptionLabel, selectionNotice, catalogNotice, retentionNotice } from './app.mjs';
import { messages, createTextController, localTime, sameValue } from './history.mjs';
import { renderMarkdown } from './markdown.mjs';
import { monitorIcons } from './icons.mjs';
import { monitorPath, projectHintKey } from '../collab-core/monitor-project.mjs';

export function messageIdentity(job, row, language = 'zh') {
  const sent = row.actor?.role === 'user';
  const system = row.actor?.role === 'system';
  const name = system ? (language === 'en' ? 'System' : '系统') :
    sent ? backendLabel(job.sourceBackend, language === 'en' ? 'Requester' : '请求方') :
    backendLabel(job.backend, language === 'en' ? 'Assistant' : '回复方');
  return {sent, name};
}

export function conversationResult(job, rows) {
  if (job.state !== 'completed') return [];
  return rows.filter(r => r.actor?.role === 'assistant' && !r.partial && r.messageId === job.jobId + ':answer').slice(-1);
}

export function mountMonitor(root, api) {
  const doc = root.ownerDocument, win = doc.defaultView;
  const receipts = alertReceipts(win);
  const board = createBoard(receipts.isRead), {state} = board;
  let hostProject = monitorPath(api.project), projectList;
  let contextProject = hostProject, dispatchKey;
  let snapshotKey, explicitScope=false, waitingForProject=false, notified=false;
  state.project = hostProject;
  let lang = 'zh', theme = 'auto', userTheme = 'auto', split, folded = false;
  let visible = api.visible !== false, disposed = false, searchSlot, priorFocus;
  const mounted = new Map(), listeners = new AbortController();
  const listen = (el, name, fn) => el.addEventListener(name, fn, {signal:listeners.signal});
  const t = (zh,en) => lang === 'en' ? en : zh;
  const node = (tag, cls, ...items) => {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    el.append(...items.filter(x => x != null));
    return el;
  };
  const div = (cls,...items) => node('div', cls, ...items);
  const span = text => node('span','',text);
  function icon(name, cls = '') {
    const make = tag => doc.createElementNS('http://www.w3.org/2000/svg', tag);
    const svg = make('svg');
    for (const [key,value] of Object.entries({viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', 'stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',class:cls})) svg.setAttribute(key,value);
    for (const [tag,attributes] of monitorIcons[name]) {
      const child = make(tag);
      for (const [k,v] of Object.entries(attributes)) child.setAttribute(k,v);
      svg.append(child);
    }
    return svg;
  }
  function button(label, glyph, fn, cls='icon') {
    const el = node('button',cls);
    el.type = 'button'; el.onclick = fn;
    describe(el,label,glyph);
    return el;
  }
  function describe(el,label,glyph,content=span) {
    if (el.title === label && el.dataset.glyph === (glyph || '')) return;
    el.title = label; el.setAttribute('aria-label', label); el.dataset.glyph = glyph || '';
    el.textContent = '';
    if (glyph) el.append(icon(glyph));
    if (label&&!el.classList.contains('icon')) el.append(content(label));
  }
  // Keep the distinguishing suffix in view without measuring the host font.
  function taskTitle(text) {
    const chars=Array.from(text);
    const end=Math.min(6,Math.floor(chars.length/2));
    const split=chars.length-end;
    return node('span','task-title',span(chars.slice(0,split).join('')),span(chars.slice(split).join('')));
  }
  const press = (el,val) => el.setAttribute('aria-pressed', String(val));
  function when(value,seconds=false) {
    const date = localTime(value,'—');
    const time = node('time','',date.text.slice(0,seconds?19:16));
    if(date.dateTime){
      time.dateTime = date.dateTime;
      time.title = date.text + ' · ' + date.title;
    }
    return time;
  }
  const title = j => j.session || j.jobId;
  const alertList = () => ['attention','read','faults'].includes(state.filter);
  const turnLabel = (index,n) => t('第 '+(n-index)+' 轮','Turn '+(n-index));
  const turnCount = j => {
    const n = board.turns(j).length;
    return n > 1 ? t(n+' 轮',n+' turns') : '';
  };
  const direction = j => jobDirection(j,t);
  const project = j => safeText(j?.cwd).split(/[\\/]/).filter(Boolean).at(-1) || '';
  const tone = j => isActiveJob(j)?'live':needsAttention(j)?'warn':j.state === 'completed'?'ok':'dim';
  const mark = j => icon(({live:'LoaderCircle',warn:'TriangleAlert',ok:'CircleCheck',dim:'CircleSlash'})[tone(j)],tone(j));
  const label = j => jobLabel(j,lang);
  const identifier = j => [j.cwd, j.session, direction(j), j.jobId].filter(Boolean).join(' · ');
  const warning = (j, details=j.observationDetails, gap=false, failedTool=false) => observationPresentation(j.state, details, observationGap(gap,j), lang,failedTool);
  const controls = watchBoard(board, { ...api, async list(args, signal) {
    const page = await api.list(args, signal);
    signal.throwIfAborted();
    return catalog(page);
  } }, render, win, job => {
    const path=job.transport==='desktop-bridge'?'':monitorPath(job.cwd);
    explicitScope=true;
    waitingForProject=false;
    if(projectHintKey(path)!==projectHintKey(state.project))switchProject(path,{keepLink:true});
  });
  const refreshLayout = (catalog = false) => { controls.invalidate(catalog); render(); };
  function layout(overview) {
    for(const item of mounted.values())item.save();
    state.focus=''; state.retained=''; state.overview=overview;
    refreshLayout(true);
  }
  function inspect(id) {
    state.retained=board.filtered().some(j=>j.jobId===id)?'':id;
    state.selected=id; state.focus=''; state.overview=true; folded=false;
    if(alertList())board.pane(id).explain=true;
    refreshLayout();
  }
  function focusJob(id) {
    mounted.get(state.focus||id)?.save();
    state.focus = state.focus ? '' : id;
    refreshLayout();
  }
  function choose(id) {
    closeDialog();
    const focused=state.slots.findIndex(s=>s.selected===state.focus);
    const target=focused>=0&&!state.slots[focused].pinned?focused:searchSlot;
    if (!state.overview && board.choose(id,target)) {
      if (state.focus) state.focus=id;
      refreshLayout();
    } else {
      state.filter='all'; state.query=''; ui.query.value='';
      inspect(id);
    }
  }
  function showAlert() {
    state.query=''; ui.query.value=''; state.filter='attention';
    const j = board.filtered()[0];
    if (!j) return;
    const p=board.pane(j.jobId);
    p.mode='conversation';
    inspect(j.jobId);
  }
  let ui;
  function build() {
    const logo = div('brand',icon('Layers','accent'),node('strong','',t('协作监控','Collaboration')));
    const name = button('', 'ChevronDown', showProjects, 'project');
    logo.append(name);
    const parallel = button(t('并排监控','Parallel'),'Columns2',()=>layout(false),'');
    const overview = button(t('任务总览','Tasks'),'Table2',()=>layout(true),'');
    const options = button(t('布局与设置','Layout and settings'),'Settings2',()=>showSettings());
    const nav = div('nav', div('segment',parallel,overview),options);
    const attention = button('',null,showAlert,'attention');
    const search = button(t('搜索任务','Search'),'Search',()=>showSearch(),'search');
    const header = node('header','',logo,nav,div('actions',attention,search));
    const notice = div('notice');
    notice.setAttribute('role','status');
    const retry = button(t('刷新','Refresh'),'RotateCw',()=>controls.refresh());
    const status = div('status', notice,retry);
    const dialog = node('dialog','');
    dialog.oncancel = e=>{e.preventDefault(); closeDialog()};
    dialog.onclick = e=>{if(e.target===dialog)closeDialog()};
    const panes = div('panes');
    const filters = div('filters'), categories=div('categories');
    const filterButtons = new Map();
    for (const [k,caption] of [['all',t('全部','All')],['active',t('进行中','Active')],['attention',t('需关注','Attention')],['read',t('已读提醒','Read alerts')],['complete',t('已完成','Done')],['faults',t('检查故障','Check failures')]]) {
      const b = button(caption,null,()=>{state.retained='';state.filter=k;folded=false;refreshLayout()},'tab');
      categories.append(b);filterButtons.set(k,{b,caption});
    }
    const query = node('input','');
    query.type='search'; query.placeholder=t('筛选当前列表','Filter tasks');query.value=state.query;
    query.setAttribute('aria-label',query.placeholder);
    query.oninput=()=>{state.retained='';state.query=query.value;folded=false;refreshLayout()};
    const clearQuery=button(t('清除筛选条件','Clear search'),'X',()=>{
      query.value='';query.oninput();query.focus({preventScroll:true});
    });
    const queryBox=div('query-box',query,clearQuery);
    const fold = button('',null,()=>{folded=!folded;render()});
    filters.append(categories,queryBox,fold);
    const headings = div('row labels',...[t('会话','Session'),t('协作方向','Route'),t('状态','Status'),t('最新记录','Latest record'),t('更新','Updated')].map(span));
    const rows=div('rows'), emptyLabel=span(''), noRows=div('empty',emptyLabel,button(t('清除筛选','Clear filters'),null,()=>{
      state.filter='all';query.value='';query.oninput();
    },'action'));
    const grid = div('grid',headings,rows);
    const handle=button(t('拖动调整高度，双击复位','Drag to resize, double click to reset'),'Ellipsis',null,'handle icon');
    const resize = value => {split=Math.max(18,Math.min(70,value));render()};
    handle.onpointerdown=e=>handle.setPointerCapture(e.pointerId);
    handle.onpointermove=e=>{
      if (!handle.hasPointerCapture(e.pointerId)) return;
      const rect=workspace.getBoundingClientRect();
      resize((e.clientY-rect.top)*100/rect.height);
    };
    handle.ondblclick=()=>{split=undefined;render()};
    handle.onkeydown=e=>{
      if(['ArrowUp','ArrowDown'].includes(e.key))resize((split??42)+(e.key==='ArrowDown'?5:-5));
    };
    const catalog=div('catalog',filters,grid,noRows,handle);
    const blank=div('empty');
    const workspace=div('workspace',catalog,panes,blank);
    root.textContent='';root.append(header,status,workspace,dialog);
    ui = {header,name,parallel,overview,attention,notice,status,dialog,panes,catalog,grid,rows,filterButtons,query,clearQuery,fold,noRows,emptyLabel,handle,workspace,blank};
  }
  function closeDialog() {
    projectList?.abort();projectList=null;
    if(ui.dialog.open)ui.dialog.close();
    ui.dialog.textContent='';
    if(priorFocus?.isConnected)priorFocus.focus({preventScroll:true});
    ui.dialog.jobs=null;ui.dialog.jobId=null;priorFocus=null;
  }
  function openDialog(caption,...contents) {
    const d=ui.dialog;
    priorFocus=root.getRootNode().activeElement;
    d.jobs=state.jobs;d.revocation=state.revocation;d.textContent='';
    d.append(div('modal',div('modal-title',node('strong','',caption),button(t('关闭','Close'),'X',closeDialog)),...contents));
    d.showModal();
  }
  function switchProject(path,{reset=false,keepLink=false}={}) {
    if(ui.dialog.open)closeDialog();
    if(!reset&&projectHintKey(path)===projectHintKey(state.project))return;
    clearPanels();
    ui.query.value='';ui.rows.textContent='';folded=false;searchSlot=undefined;
    const link=keepLink&&state.pendingHost;
    controls.setProject(path);
    if(link)board.host(link);
    render();
  }
  function setProject(value,initial=false) {
    if(initial&&(explicitScope||notified))return;
    if(!initial)notified=true;
    contextProject=monitorPath(value);
    if(!dispatchKey)followProject(contextProject,initial);
  }
  function followProject(path,keepLink) {
    if(!waitingForProject&&projectHintKey(path)===projectHintKey(hostProject))return;
    explicitScope=waitingForProject=false;
    hostProject=path;
    switchProject(path,{keepLink});
  }
  function openProject(path) {
    const reset=waitingForProject||!!state.pendingHost;
    explicitScope=true;
    waitingForProject=false;
    switchProject(path,{reset});
  }
  function catalog(page) {
    const path=monitorPath(page.dispatchProject);
    if(path){
      const key=projectHintKey(path);
      if(key!==dispatchKey && !(dispatchKey===undefined && explicitScope))followProject(path,true);
      dispatchKey=key;
      return page;
    }
    if(dispatchKey){
      if(page.partial)return page;
      dispatchKey=undefined;
      snapshotKey=undefined;
      if(!page.hostProjectUnavailable&&!explicitScope)followProject(monitorPath(page.hostProject ?? contextProject),true);
    }
    // Repeated snapshots are not new navigation events. A context notification
    // or explicit opener may be newer than the server's last roots response.
    if(page.hostProjectUnavailable){
      if(explicitScope)return page;
      if(!waitingForProject){
        waitingForProject=true;
        hostProject='';
        switchProject('',{reset:true,keepLink:true});
      }
      return {jobs:[],hasMore:false};
    }
    if(typeof page.hostProject==='string'){
      const key=projectHintKey(page.hostProject);
      const baseline=snapshotKey===undefined&&(explicitScope||(hostProject&&(notified||!key)));
      if(waitingForProject||(!baseline&&key!==snapshotKey))followProject(monitorPath(page.hostProject),true);
      snapshotKey=key;
    }
    return page;
  }
  async function showProjects(){
    const options=div('results projects');
    const seen=new Set();
    function item(path,label) {
      const key=projectHintKey(path);
      if(seen.has(key))return;
      seen.add(key);
      const b=button(label,null,()=>openProject(path),'option');
      press(b,key===projectHintKey(state.project));
      if(path)b.append(node('small','',path));
      options.append(b);
    }
    item('',t('全部项目','All projects'));
    if(hostProject)item(hostProject,t('当前项目 · ','Current · ')+project({cwd:hostProject}));
    if(state.project)item(state.project,project({cwd:state.project}));
    openDialog(t('切换项目','Switch project'),options);
    const request=projectList=new AbortController();
    try {
      const {projects,partial}=await api.list({projectsOnly:true},request.signal);
      if(request.signal.aborted)return;
      for(const path of projects)item(path,project({cwd:path})||path);
      if(partial)options.append(div('muted',t('部分项目不可用','Project list incomplete')));
    } catch {
      if(!request.signal.aborted)options.append(div('muted',t('项目列表读取失败','Could not load projects')));
    }
  }
  function showSearch(slot) {
    searchSlot=slot;
    const input=node('input','lookup'),results=div('results');
    input.type='search';input.placeholder=t('搜索会话、项目、执行方或 ID','Search session, project, agent or ID');
    input.setAttribute('aria-label',input.placeholder);
    const scope=state.project?project({cwd:state.project}):t('全部项目','All projects');
    const range=div('search-range muted',span(t('仅搜索已加载的会话 · ','Loaded sessions only · ')+scope));
    if(state.project)range.append(button(t('在全部项目中搜索','Search all projects'),null,()=>{
      const term=input.value;
      openProject('');
      state.overview=true;state.filter='all';
      ui.query.value=term;ui.query.oninput();
    },'accent'));
    let matches=[];
    function fill(){
      matches=board.filtered(input.value,'all');
      results.textContent='';
      for(const j of matches){
        const b=button('',null,()=>choose(j.jobId),'option task-option');
        b.append(mark(j),taskTitle(title(j)));
        b.append(node('small','',direction(j)+' · '+[project(j),turnCount(j),'#'+j.jobId.slice(-8)].filter(Boolean).join(' · ')),when(j.updatedAt||j.createdAt));
        b.title=identifier(j);b.setAttribute('aria-label',lang==='zh'?jobOptionLabel(j):identifier(j));
        results.append(b);
      }
      if(!matches.length) results.append(div('empty',t('没有匹配的任务','No matching tasks')));
    }
    input.oninput=fill;
    input.onkeydown=e=>{
      if(e.key==='Enter'&&!e.isComposing&&matches[0]){
        e.preventDefault();
        choose(matches[0].jobId);
      }
    };
    fill();
    openDialog(slot==null?t('搜索任务','Search tasks'):t('切换本栏任务','Change task'),input,range,results);
    input.focus();
  }
  function applyTheme(){
    const choice=userTheme==='auto'?theme:userTheme;
    root.dataset.theme=choice==='auto'?(win.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark'):choice;
  }
  function showSettings(){
    const columns=div('choices'), themes=div('choices');
    for (const [i,name] of [t('自动','Auto'),t('单栏','One'),t('双栏','Two'),t('三栏','Three')].entries()) {
      const b=button(name,null,()=>{state.columns=i;closeDialog();layout(false)},'action');
      b.disabled=i>state.capacity;press(b,i===state.columns);columns.append(b);
    }
    for(const [key,name,glyph] of [['auto',t('跟随宿主','Host'),'Monitor'],['dark',t('深色','Dark'),'Moon'],['light',t('浅色','Light'),'Sun']]){
      const b=button(name,glyph,()=>{userTheme=key;applyTheme();closeDialog()},'action');
      press(b,userTheme===key);themes.append(b);
    }
    const copy=healthCopy(lang),checks=div('checks',node('strong','',copy.title),node('p','muted',copy.scope));
    for(const {job,snapshot} of workspaceChecks(state.jobs)){
      const health=healthText(snapshot,copy,job.backend);
      checks.append(button([job.cwd,job.backend,health.title,localTime(snapshot.checkedAt,'—').text].join(' · '),null,()=>{
        closeDialog();state.filter='all';state.query='';ui.query.value='';inspect(job.jobId);
      },'check'));
    }
    if(checks.childElementCount===2)checks.append(node('p','muted',copy.empty));
    openDialog(t('布局与设置','Layout and settings'),columns,themes,
      button(t('刷新只读记录','Refresh records'),'RotateCw',()=>{closeDialog();controls.refresh()},'action'),checks,
      node('p','muted',t('只读历史。执行中是最近记录的状态，不能证明进程仍存活。','Read-only history. Stored state does not prove that a process is alive.')));
  }
  function modelInfo(job,sent) {
    const models=job.turnModels??{};
    const actual=sent?models.sender:models.reported;
    const specified=sent?models.declared:models.requested;
    const awaiting=!sent&&isActiveJob(job);
    if(awaiting&&!actual&&!specified)return t('等待执行端回报模型与推理强度','Waiting for model and effort');
    const field=(key,missing)=>actual?.[key] || (specified?.[key]
      ? specified[key]+(sent?t('（自报）',' (declared)'):t('（指定）',' (requested)')) : missing);
    return field('model',awaiting?t('模型待回报','Model pending'):t('模型未记录','Model not recorded'))+' · '+
      field('reasoningEffort',awaiting?t('推理强度待回报','Effort pending'):t('推理强度未记录','Effort not recorded'));
  }
  function details(j,p) {
    const copy=healthCopy(lang), snapshot=workspaceSnapshot(j,p[p.mode==='activity'?'activity':'conversation'].observationDetails);
    const health=healthText(snapshot,copy,j.backend);
    const dl=node('dl','');
    for(const [k,v] of [...jobDetailFields(j,t),
      [t('发起方模型与推理强度','Sender model and effort'),modelInfo(j,true)],
      [t('回复方模型与推理强度','Responder model and effort'),modelInfo(j,false)],
      [t('更新时间','Updated'),localTime(j.updatedAt,'—').text],[copy.snapshot,[health.title,health.evidence,localTime(snapshot.checkedAt,'—').text].join(' · ')]]) {
      if(v)dl.append(node('dt','',k),node('dd','',String(v)));
    }
    const slot=state.slots.find(s=>s.selected===j.jobId);
    if(slot&&!state.overview&&lang==='zh')dl.append(node('dt','','跟随'),node('dd','',selectionNotice(slot,state.jobs)));
    openDialog(t('任务详情','Task details'),dl,node('p','muted',health.guide),node('p','muted',j.observationNote||''));
    ui.dialog.jobId=j.jobId;
  }


  function drawCatalog(){
    const rows = board.filtered();
    ui.clearQuery.hidden=!state.query;
    for(const [k,{b,caption}] of ui.filterButtons) {
      const total=board.filtered(state.query,k).length;
      b.hidden=(k==='faults'||k==='read')&&!total&&state.filter!==k;
      describe(b,(k==='all'&&state.query?t('匹配','Matches'):caption)+' '+total);
      press(b,k===state.filter);
    }
    describe(ui.fold,folded?t('展开列表','Show tasks'):t('收起列表','Hide tasks'),folded?'PanelTopOpen':'PanelTopClose');
    ui.grid.hidden=folded||!rows.length;
    ui.fold.hidden=ui.handle.hidden=!rows.length;
    ui.noRows.hidden=!!rows.length||!state.jobs.length;
    if(!ui.noRows.hidden)setText(ui.emptyLabel,state.filter==='attention'&&!state.query&&!state.error&&!state.catalog?.partial
      ?t('暂无需关注的会话','No pending alerts'):t('没有匹配的任务','No matching tasks'));
    const selected=board.visible()[0];
    reconcileNodes(ui.rows,rows.map(j=>({key:j.jobId,value:j})),
      j=>button('',null,()=>inspect(j.jobId),'row'),
      (b,j)=>{
        press(b,selected===j.jobId);
        const group=board.turns(j);
        const turn=alertList()&&group.length>1?turnLabel(group.indexOf(j),group.length):'';
        const count=turnCount(j);
        if(b.job===j&&b.turns===count&&b.turn===turn)return;
        b.turns=count;b.turn=turn;
        const updated=when(j.updatedAt||j.createdAt);
        const view=warning(j);
        const latest=view.latest||view.summary.split('\n')[0]||(workspaceSnapshot(j).fault?healthText(workspaceSnapshot(j),healthCopy(lang),j.backend).title:label(j));
        b.job=j; b.title=[identifier(j),turn,count,view.latest&&view.summary].filter(Boolean).join(' · ');b.setAttribute('aria-label',b.title+' · '+label(j)+' · '+updated.textContent);
        b.textContent='';
        const titleNode=node('strong','',taskTitle(turn?turn+' · '+title(j):title(j)));
        titleNode.append(node('small','',[count,project(j),'#'+j.jobId.slice(-8)].filter(Boolean).join(' · ')));
        b.append(titleNode,span(direction(j)),node('span',tone(j),mark(j),label(j)),node('span',view.latest?'diagnostic':'',latest),updated);
      });
  }
  function noticeFor(p,j,v){
    const details=j.observationDetails??v.observationDetails;
    const view=warning(j,details,p.gap,v.events.some(e=>e.kind==='tool.failed'));
    const snapshot=workspaceSnapshot(j,details);
    const health=healthText(snapshot,healthCopy(lang),j.backend);
    const alert=needsAttention(j)||snapshot.fault||view.warning||p.gap||j.observationGap;
    const summaryText = [view.summary,
      snapshot.fault?health.title:'', snapshot.promptSubmitted===false?health.evidence:'',
      j.storedState?j.observationNote:''].filter(Boolean).join('\n');
    const explanation = [view.technical, snapshot.fault?health.guide:''].filter(Boolean).join('\n');
    return {alert,summaryText,explanation};
  }
  function activityTitle(row) {
    const names={read:'读取',edit:'编辑',delete:'删除',move:'移动',search:'搜索',execute:'执行',fetch:'获取',switch_mode:'切换模式',other:'其他工具',
      pending:'等待中',in_progress:'进行中',started:'已开始',completed:'已完成',failed:'失败',cancelled:'已取消'};
    return row.type==='tool.activity'?[row.payload.toolKind||t('工具','Tool'),row.payload.status]
      .filter(Boolean).map(value=>t(names[value]||value,value)).join(' · '):t(row.role,row.type);
  }
  function activityCard(row) {
    const title=activityTitle(row);
    const failed = row.payload?.status==='failed'||row.type==='job.failed'||row.type==='observation.gap';
    const glyph=failed?'TriangleAlert':row.type==='tool.activity'?'Code':'FileText';
    const card=node('details','activity');
    card.append(node('summary','',icon(glyph,failed?'warn':''),span('#'+row.seq+' '+title),when(row.time,true)));
    if(row.updates){
      const count=t(toolCardSummary(row),row.eventCount+' events · '+row.updateCount+' updates');
      card.append(node('p','muted',count));
      for(const u of row.updates)card.append(div('update',when(u.occurredAt,true),span(['#'+u.seq,u.kind,u.payload.status,
        u.payload.exitCode!=null?'exit '+u.payload.exitCode:'',u.late?t('终态后','late'):''].filter(Boolean).join(' · '))));
    } else card.append(node('p','muted',['#'+row.seq,row.type,row.text,row.technical].filter(Boolean).join(' · ')));
    return card;
  }
  function formatBody(body,text,raw,breaks,verdict) {
    body.textContent='';
    if(raw)body.append(node('div','literal',text));
    else {
      const marker=verdict && '\n[REVIEW:'+verdict.toUpperCase()+']';
      if(marker && text.trimEnd().endsWith(marker))text=text.trimEnd().slice(0,-marker.length).trimEnd();
      renderMarkdown(body,text,lang,breaks);
    }
  }
  function textReader(container,p,endpoint,seq,jobId=p.id,breaks,verdict) {
    const preview = container.querySelector('.md');
    const body=div('md'),feedback=div('muted'),more=button('',null,()=>reader.load(),'action');
    container.append(body,feedback,more);
    let last;
    const reader=createTextController({
      jobId,endpoint,seq,call:(name,args,signal)=>api[name](args,signal),
      onChange(s) {
        if(last!==s.text){
          last=s.text;
          body.hidden=!last;
          if(preview)preview.hidden=!!last;
          formatBody(body,last,p.raw,breaks,verdict);
        }
        if(accessLost({code:s.error})){
          controls.revoke(jobId,{code:s.error});
          return;
        }
        const notes=[s.sourceTruncated?t('来源文本已截断','Truncated at source'):'',
          s.bounded?t('已到显示上限','Display limit reached'):''].filter(Boolean);
        setText(feedback,s.error?t('读取失败，请重试','Read failed. Retry.'):s.available===false?(s.reason==='unsupported'?t('此通道不支持独立结果，请查看对话','See chat for this transport'):t('没有独立保存的结果','No separately saved reply')):
          notes.join(' · '));
        describe(more,s.busy?t('正在读取…','Loading…'):s.cursor?t('继续读取','Load more'):t('读取全文','Read full text'));
        more.disabled=s.busy;more.hidden=!s.more||s.bounded;
      }
    });
    describe(more,t('读取全文','Read full text'));
    if(endpoint==='result') void reader.load();
    return {dispose:reader.dispose,format(){if(last)formatBody(body,last,p.raw,breaks,verdict)}};
  }
  function messageCard(card,j,row,p){
    const {sent,name}=messageIdentity(j,row,lang);
    const glyph=name==='Codex'?'Hexagon':name==='DSH'?'Layers':'Sparkle';
    const author=div('author',icon(glyph,name==='Codex'?'ok':'accent'),node('b','',name),when(row.occurredAt));
    if(row.partial)author.append(node('small','muted',t('片段','Partial')));
    card.className=sent?'message sent':'message';
    card.append(author);
    if (row.actor?.role === 'assistant' || sent) {
      card.model=div('model-info',modelInfo(j,sent));
      card.append(card.model);
    }
    const body=div('md');
    const breaks=p.mode==='conversation'?row.breaks:undefined;
    card.format=()=>formatBody(body,row.text,p.raw,breaks,row.verdict);
    card.format();
    card.append(body);
    if(row.sourceTruncated)card.append(div('warn',t('来源文本已截断','Truncated at source')));
    if(row.previewTruncated && api.text)card.reader=textReader(card,p,'text',row.seq,j.jobId,breaks,row.verdict);
  }
  function makePanel(id){
    const p=board.pane(id);
    let j, viewKey, lastView, lastWindow, lastJob, renderedMode, lastAlertFilter, baseline=0, pending=false;
    const caption=div('caption'), symbol=div('symbol'), badge=span(''), route=button('',null,()=>details(j,p),'route');
    const name=button('',null,()=>showSearch(state.overview?undefined:state.slots.findIndex(s=>s.selected===id)),'choose');
    const expand=button('',null,()=>focusJob(id));
    const send=button(t('在并排中查看','Show in parallel'),'Columns2',()=>{
      if(board.choose(id))layout(false);
    },'send');
    const turnPicker=button('', 'ChevronDown',showTurns,'turn-picker');
    const receipt=button('',null,()=>{
      const atEnd=nearBottom(scroll,2);
      receipts.toggle(j);
      if(state.overview && (state.filter==='attention'||state.filter==='read')) {
        state.retained=p.paused||p.reading||p.manual?id:'';
      }
      refreshLayout();
      // The retained-turn notice changes the height of the reading viewport.
      if(state.retained===id&&atEnd)alignEnd();
    },'receipt');
    caption.append(symbol,div('who',div('name',name,badge),div('route-line',route,turnPicker)),send,expand);
    let prior=[], lastGroup=[], labelGroup, openingEarlier=false;
    function selectTurn(turn){
      if(turn.jobId===id)return;
      if(state.overview){
        state.selected=state.retained=turn.jobId;
      } else {
        const slot=state.slots.findIndex(s=>s.selected===id);
        if(!board.choose(turn.jobId,slot))return;
      }
      if(state.focus)state.focus=turn.jobId;
      board.pane(turn.jobId).mode=p.mode;
      refreshLayout();
    }
    function showTurns(){
      const group=board.turns(j);
      const options=div('results');
      for(const [i,turn] of group.entries()){
        const b=button(turnLabel(i,group.length)+' · '+label(turn),null,()=>{
          closeDialog();
          selectTurn(turn);
        },'option');
        press(b,turn.jobId===id);
        b.append(node('small','','#'+turn.jobId.slice(-8)),when(turn.createdAt));
        options.append(b);
      }
      openDialog(t('选择轮次','Select turn'),options);
    }
    const tabs=div('tabs'), switches=new Map();
    const panel=node('section','panel');
    const scroll=div('scroll'),feed=div('feed'),loader=div('muted loader');
    const log=div('log'),notice=node('details','evidence'),head=node('summary',''),explanation=node('p','');
    notice.append(head,explanation);
    const history=div('history'), tail=button('', 'Code',()=>changeMode('activity'),'tail muted');
    const backToChat=button('','MessageSquare',()=>{
      changeMode('conversation');
      if(!p.paused)resume();
    },'action');
    tail.hidden=true;
    const next=button(t('继续读取','Load more'),'ChevronDown',()=>manual('next'),'action');
    const start=button(t('从头阅读','Read from start'),'History',()=>manual('restart'),'action');
    history.append(next,start);
    const jump=button('',null,resume,'jump');
    const pause=button('',null,()=>{if(p.paused)resume();else{p.paused=true;refreshLayout()}});
    function togglePin(){
      const slot=state.slots.find(s=>s.selected===id);
      board.intent(id,slot.mode==='fixed'||slot.suspended?'auto':'fixed');refreshLayout();
    }
    const pin=button('',null,togglePin);
    const selectionHint=button('',null,togglePin,'selection-hint');
    const raw=button('',null,()=>{
      p.raw=!p.raw;
      for(const card of log.children){
        card.format?.();
        card.reader?.format();
      }
      drawTools();
      if(following())alignEnd();
      baseline=scroll.scrollTop;
    });
    const tools=div('tools',receipt,raw,pause,pin);
    for(const [key,zh,en,glyph] of [['conversation','对话','Chat','MessageSquare'],['activity','执行','Activity','Code'],['result','结果','Result','Layers']]) {
      const b=button(t(zh,en),glyph,()=>{if(p.mode!==key)changeMode(key)},'tab');
      tabs.append(b);switches.set(key,b);
    }
    tabs.append(tools);
    const older=button(t('加载更早对话','Load earlier turns'),'History',()=>{
      p.priorLimit+=3;
      suspend();
      openingEarlier=true;
      controls.page(id,'previous');
      draw(true);
    },'older action');
    feed.append(older,log,notice,loader,backToChat,history,tail);
    scroll.append(feed);scroll.tabIndex=0;
    panel.append(div('panelhead',caption,tabs,selectionHint),scroll,jump);
    // Keep following the last batch even when completion arrives in the
    // catalog before the final message page. Historical views start as before.
    let live=false;
    const following=()=>live&&!p.reading&&!p.manual&&!p.paused;
    function alignEnd(){
      scroll.scrollTop=scroll.scrollHeight;
      baseline=scroll.scrollTop;
    }
    // Remember the paragraph at the centre of the viewport, not a DOM node:
    // changing the number of columns can unmount and remount the same turn.
    const blocks='p,li,pre,tr,blockquote,h1,h2,h3,h4,h5,h6';
    function captureReading(){
      if(!scroll.scrollTop)return;
      const middle=scroll.getBoundingClientRect().top+scroll.clientHeight/2;
      const visible=el=>el.getBoundingClientRect().bottom>middle;
      // Message cards are ordered. Bound layout reads during long scrolls.
      let lo=0,hi=log.children.length;
      while(lo<hi){
        const mid=(lo+hi)>>1;
        if(visible(log.children[mid]))hi=mid;
        else lo=mid+1;
      }
      const card=log.children[lo];
      if(!card)return;
      const parts=card.querySelectorAll(blocks);
      const index=Array.prototype.findIndex.call(parts,visible);
      const box=(parts[index]??card).getBoundingClientRect();
      return {key:card.dataset.key,index,offset:(middle-box.top)/Math.max(1,box.height)};
    }
    function restoreReading(){
      const saved=p.positions.get(p.mode);
      if(!saved)return;
      const anchor=saved.anchor;
      const card=anchor&&Array.prototype.find.call(log.children,el=>el.dataset.key===anchor.key);
      if(!card)scroll.scrollTop=saved.top;
      else{
        const box=(card.querySelectorAll(blocks)[anchor.index]??card).getBoundingClientRect();
        scroll.scrollTop+=box.top+anchor.offset*box.height-scroll.getBoundingClientRect().top-scroll.clientHeight/2;
      }
      baseline=scroll.scrollTop;
    }
    let width, height;
    function reflow(fromObserver=false){
      const changed=width!==scroll.clientWidth||height!==scroll.clientHeight;
      width=scroll.clientWidth;height=scroll.clientHeight;
      if(!changed&&!fromObserver)return;
      if(following())alignEnd();
      else if(changed&&width&&height)restoreReading();
    }
    const sizing=new win.ResizeObserver(()=>reflow(true));
    sizing.observe(scroll);
    sizing.observe(feed);
    const view=()=>p[p.mode==='activity'?'activity':'conversation'];
    function manual(action) {
      if(controls.paging(id))return;
      pending=false;
      board.intent(id,'reading');
      if(action==='restart'){scroll.scrollTop=0;p.positions.delete(viewKey)}
      controls.page(id,action,lastWindow);
      draw();
    }
    function changeMode(mode){
      save();openingEarlier=false;p.mode=mode;
      // The catalog retains a turn. Only this tab owns its reading position.
      p.reading=!!p.positions.get(mode)?.reading;
      p.manual=false;viewKey=null;pending=false;
      refreshLayout();
      if(p.paused&&!view().loaded&&(p.mode!=='result'||resultSource(j,api)==='conversation'))controls.page(id,'next');
    }
    function save(){
      if(viewKey&&!following()&&width===scroll.clientWidth){
        p.positions.set(viewKey,{top:scroll.scrollTop,reading:p.reading||p.manual,anchor:captureReading()});
      }
    }
    function clearReaders(){
      for(const el of log.children)el.reader?.dispose();
    }
    function suspend(){
      if(p.reading)return;
      p.reading=true;board.intent(id,'reading');drawTools();
    }
    function resume(focus=true){
      openingEarlier=false;p.paused=false;p.manual=false;p.reading=false;pending=false;
      p.positions.delete(viewKey);
      if(state.retained===id){
        state.retained='';
        if(!board.visible().includes(id)){refreshLayout();return}
      }
      draw(true);alignEnd();
      if(focus)scroll.focus({preventScroll:true});
      controls.refresh(false);
    }
    scroll.onwheel=e=>{if(e.deltaY<0&&!e.shiftKey&&scroll.scrollTop>0)suspend()};
    scroll.onkeydown=e=>{if(['ArrowUp','PageUp','Home'].includes(e.key))suspend()};
    scroll.onscroll=()=>{
      if(width!==scroll.clientWidth){reflow();return}
      if(scroll.scrollTop<baseline-1&&!nearBottom(scroll))suspend();
      else if(p.reading&&!p.paused&&!p.manual&&scroll.scrollTop>baseline&&nearBottom(scroll,2))resume(false);
      if(scroll.scrollTop!==baseline)save();
      baseline=scroll.scrollTop;
    };
    scroll.addEventListener('focusin',e=>{if(e.target.tagName==='SUMMARY')suspend()});
    function drawTools(){
      backToChat.hidden=p.mode!=='result'||!isActiveJob(j);
      if(!backToChat.hidden)describe(backToChat,p.paused?t('返回对话','Back to chat'):t('查看最新对话','View latest chat'),'MessageSquare');
      const slot=state.slots.find(s=>s.selected===id);
      pin.hidden=state.overview||!slot;
      const fixed=slot?.mode==='fixed', held=slot?.suspended;
      selectionHint.hidden=pin.hidden||(!fixed&&!held);
      if(!selectionHint.hidden)describe(selectionHint,fixed
        ?t('本栏已固定 · 取消固定','Task pinned · Unpin')
        :t('自动换任务已暂停 · 恢复','Task switching paused · Resume'));
      describe(pin,fixed?t('取消固定','Unpin'):held?t('恢复自动选任务','Resume task selection'):t('固定任务','Pin task'),fixed||held?'PinOff':'Pin');
      press(pin,!!(fixed||held));
      name.disabled=!!slot?.pinned&&!state.overview;
      describe(pause,p.paused?t('恢复更新','Resume'):t('暂停更新','Pause'),p.paused?'Play':'Pause');
      press(pause,p.paused);
      raw.hidden=p.mode==='activity';
      describe(raw,p.raw?t('返回排版','Formatted'):t('查看原文','Source'),p.raw?'MessageSquare':'FileText');
      press(raw,p.raw);
      describe(expand,state.focus?t('退出专注阅读','Exit focus'):t('专注阅读','Focus'),state.focus?'Minimize2':'Maximize2');
      send.hidden=!state.overview||!!state.focus;
      send.disabled=!board.targetSlot(id);
      for(const [mode,b] of switches)press(b,p.mode===mode);
      jump.hidden=!(p.paused||p.reading||p.manual);
      describe(jump,p.paused?t('已暂停 · 恢复更新','Paused · Resume'):pending?t('有新内容 · 跳到最新','New · Jump to latest'):t('跳到最新','Jump to latest'),p.paused?'Play':'ArrowDown');
    }
    function draw(force=false){
      const v=view();
      const key=p.mode;
      const switched=key!==viewKey;
      if(switched){save();viewKey=key}
      const headerChanged=j!==p.job;
      j=p.job;
      if(!j)return;
      // MCP may have already loaded the activity window while showing chat.
      // A first visit still needs the diagnosis, a return needs its own anchor.
      const restore=switched&&p.positions.has(key);
      const filter=state.overview&&alertList()?state.filter:'';
      const alertFilter=filter&&!restore&&!p.reading&&!p.paused&&!p.manual;
      const locate=p.explain||(alertFilter&&(switched||lastAlertFilter!==filter||(!lastView?.loaded&&v.loaded)));
      lastAlertFilter=filter;
      receipt.hidden=!needsAttention(j);
      if(!receipt.hidden)describe(receipt,receipts.isRead(j)?t('恢复提醒','Restore alert'):t('标为已读','Mark as read'));
      live=p.mode!=='result'&&(isActiveJob(j)||(!switched&&live));
      const group=board.turns(j), index=group.findIndex(turn=>turn.jobId===id);
      const groupChanged=group.length!==lastGroup.length||group.some((turn,i)=>turn!==lastGroup[i]);
      const earlier=board.previous(id);
      older.hidden=p.mode!=='conversation'||index<0||index+1+earlier.length>=group.length;
      older.disabled=controls.paging(id)||p.paused||p.manual;
      const priorViews=earlier.map(turn=>p.past.get(turn.jobId)?.conversation);
      const pastChanged=groupChanged||priorViews.length!==prior.length||priorViews.some((v,i)=>v!==prior[i]);
      const removed=lastGroup.some(old=>!group.some(turn=>turn.jobId===old.jobId));
      turnPicker.hidden=index<0||group.length<2;
      if(!turnPicker.hidden)describe(turnPicker,t('第 '+(group.length-index)+' / '+group.length+' 轮','Turn '+(group.length-index)+' / '+group.length),'ChevronDown');
      if(headerChanged){
        symbol.textContent='';symbol.append(mark(j));
        describe(name,title(j),'ChevronDown',taskTitle);
        setText(badge,label(j));badge.className='badge '+tone(j);
        describe(route,direction(j),'Info');
        route.title=identifier(j);panel.setAttribute('aria-label',identifier(j));
      }
      if(labelGroup!==group){
        const refreshModels=labelGroup&&group.some((turn,i)=>turn!==labelGroup[i]);
        labelGroup=group;
        if(refreshModels)for(const card of log.children)if(card.model){
          const owner=group.find(turn=>turn.jobId===card.row.jobId)||j;
          setText(card.model,modelInfo(owner,card.row.actor?.role==='user'));
        }
      }
      drawTools();
      next.disabled=start.disabled=controls.paging(id);
      const action=timelineUpdate(lastView,v,{
        force:renderedMode!==p.mode||force||removed||locate||(openingEarlier&&!p.paused&&pastChanged), jobChanged:lastJob!==j||pastChanged, protectedReading:(p.reading||p.paused)&&!p.manual
      });
      if(action==='same'&&!switched)return;
      // Freeze history while reading, not the catalog. Late model reports
      // update the existing labels without rebuilding messages or their readers.
      const deferred=action==='defer';
      if(deferred){
        pending=lastView.events!==v.events||priorViews.some((view,i)=>view?.events!==prior[i]?.events);
        drawTools();
      }
      const initialHistory=!restore&&earlier.length>0&&(!lastView?.loaded||prior.some(v=>!v?.loaded))&&!p.reading&&!p.manual&&!p.paused;
      const rebuild=renderedMode!==p.mode || v.windowVersion!==lastView?.windowVersion;
      const changed=rebuild||pastChanged||lastView?.events!==v.events||j.state!==lastJob?.state||!sameValue(j.turnModels,lastJob?.turnModels)||
        (group.length>1 && lastView!==v);
      if(!deferred&&rebuild){clearReaders();log.textContent=''}
      renderedMode=p.mode;
      const result=p.mode==='result', source=result?resultSource(j,api):'conversation';
      const separate=source!=='conversation';
      if(!deferred&&changed){
        let rows;
        if(source==='saved')rows=[{saved:true,seq:0,jobId:id}];
        else if(source==='desktop')rows=[];
        else if(p.mode==='activity')rows=activityRows(v.events);
        else {
          rows=messages(v.events,api.conversation?v.tools??[]:p.activity.events);
          if(result)rows=conversationResult(j,rows);
        }
        const entries=[];
        function appendTurn(turn,items,window){
          if(index>=0&&group.length>1 && p.mode==='conversation'){
            const note=!window?.loaded&&!window?.error?t('读取中…','Loading…'):window?.error?t('读取失败','Read failed'):
              window.hasMore||window.clipped?t('部分记录','Partial'):label(turn);
            entries.push({key:turn.jobId+'-divider',value:{divider:turnLabel(group.indexOf(turn),group.length)+' · '+note,jobId:turn.jobId}});
          }
          const verdict=(turn.observationDetails??window?.observationDetails)?.reviewVerdict;
          const final=verdict && items.findLast(row=>row.saved||row.actor?.role==='assistant');
          for(const row of items)entries.push({key:row.saved?'saved':row.readingSeq?turn.jobId+'-msg-'+row.readingSeq:timelineKey(row),value:row===final?{...row,verdict}:row});
        }
        earlier.forEach((turn,i)=>{
          const prior=priorViews[i];
          const tools=api.conversation?prior?.tools:p.past.get(turn.jobId)?.activity.events;
          appendTurn(turn,messages(prior?.events??[],tools??[]),prior);
        });
        appendTurn(j,rows,v);
        const keep=new Set(entries.map(e=>e.key));
        for(const card of log.children)if(!keep.has(card.dataset.key))card.reader?.dispose();
        reconcileNodes(log,entries,()=>node('article',''),(card,row)=>{
          const owner=group.find(turn=>turn.jobId===row.jobId)||j;
          // A selection or status refresh must not tear down expanded text,
          // in-flight text pages or open activity details.
          if(sameValue(card.row,row))return;
          card.model=null;
          card.reader?.dispose();card.textContent='';card.row=row;
          if(row.divider){
            const divider=button(row.divider,null,()=>owner.jobId===id?showTurns():selectTurn(owner),'turn-divider');
            divider.title=t('查看轮次','View turn')+' · '+row.divider;
            card.append(divider);
          }
          else if(row.saved)card.reader=textReader(card,p,'result',undefined,id,undefined,row.verdict);
          else if(row.readingSeq){
            if(result)card.append(div('muted',t('来自公开对话的最终回复','Final reply from public conversation')));
            messageCard(card,owner,row,p);
          }
          else card.append(activityCard(row));
        });
      }
      const tool=p.mode==='conversation'&&isActiveJob(j)&&
        latestTool(api.conversation?v.tools:p.activity.events,v.events.at(-1)?.seq??0);
      tail.hidden=!tool;
      if(tool)describe(tail,[t('最近活动','Latest activity'),activityTitle(tool),localTime(tool.time,'').text].filter(Boolean).join(' · '),'Code');
      const evidence=noticeFor(p,j,v);
      notice.hidden=!evidence.summaryText;
      notice.className='evidence'+(evidence.alert?' fault':'');
      setText(head,evidence.summaryText);setText(explanation,evidence.explanation||t('监控只读取已有记录，不会重发任务。','This monitor only reads existing records. It never resends tasks.'));
      if(locate&&!notice.hidden)notice.open=true;
      p.explain=false;
      const waiting=!backToChat.hidden;
      const resultPending=deferred&&result&&j.state==='completed'&&lastJob?.state!=='completed'&&source!=='desktop';
      const noData=result?t('暂无可展示的最终回复','No final reply available'):p.mode==='activity'?t('暂无公开执行记录','No activity yet'):t('暂无公开消息','No public messages');
      const loadStatus=resultPending?(p.paused?t('任务已完成，恢复更新后查看最终回复。','Task completed. Resume to view the final reply.'):t('任务已完成，跳到最新查看最终回复。','Task completed. Jump to latest for the final reply.')):
        source==='desktop'?t('桌面桥接请在对话中查看回复','See chat for desktop replies'):
        separate?'':v.error?t('读取失败，已保留上次记录','Read failed. Last view retained.'):
        waiting?'':!v.loaded?t('正在读取…','Loading…'):v.hasMore?t('还有更早或后续记录未读','More history available'):
        !log.childElementCount?noData:'';
      setText(loader,[
        !state.jobs.includes(j)?t('当前目录未列出此任务','Task outside current catalog'):'',
        waiting&&separate?t('任务仍在执行','In progress'):'',
        waiting&&!separate?t('任务仍在执行，完成后将在这里显示最终回复。','In progress. The final reply will appear here when the task finishes.'):'',
        loadStatus,
        !separate&&v.clipped?t(p.mode==='activity'?retentionNotice(true):'仅显示部分历史记录','History window limited'):'',
        !separate&&v.scanLimited?t('已达单页扫描上限','Scan limit reached'):'',
      ].filter(Boolean).join(' · '));
      next.hidden=!!separate||!(v.hasMore||v.error);
      start.hidden=!!separate||(!v.clipped&&!p.manual);
      history.hidden=next.hidden&&start.hidden;
      if(deferred)return;
      const pagingAlert=alertFilter&&(lastView?.hasMore||prior.some(view=>view?.hasMore));
      lastView=v;lastJob=j;prior=priorViews;lastGroup=group;
      lastWindow={conversation:p.conversation,activity:p.activity};
      if(openingEarlier){
        scroll.scrollTop=0;
        openingEarlier=controls.paging(id);
      }
      else if((locate||pagingAlert||alertFilter&&initialHistory)&&!notice.hidden) {
        p.positions.delete(key);
        scroll.scrollTop=scroll.scrollHeight;
        const delta=notice.getBoundingClientRect().top-scroll.getBoundingClientRect().top;
        if(delta<0)scroll.scrollTop+=delta;
      }
      else if(following())alignEnd();
      else if(initialHistory){p.positions.delete(key);scroll.scrollTop=scroll.scrollHeight}
      else if(switched){
        if(p.positions.has(key))restoreReading();
        else scroll.scrollTop=0;
      }
      baseline=scroll.scrollTop;
    }
    return {panel,draw,suspend,scroll,save,reflow,dispose(){sizing.disconnect();save();clearReaders();panel.remove()}};
  }


  function clearPanels(){
    for(const panel of mounted.values())panel.dispose();
    mounted.clear();
  }
  function render(){
    if(disposed||!visible||doc.hidden)return;
    const {jobs,catalog}=state;
    const ids=board.visible();
    if(ui.dialog.open&&(ui.dialog.revocation!==state.revocation||
      ui.dialog.jobId&&!board.panes.has(ui.dialog.jobId)||
      ui.dialog.jobs!==jobs&&ui.dialog.jobs.some(old=>!jobs.some(j=>j.jobId===old.jobId))))closeDialog();
    const overview=state.overview&&!state.focus;
    root.classList.toggle('overview',overview);
    root.classList.toggle('focus',!!state.focus);
    press(ui.parallel,!state.overview);press(ui.overview,state.overview);
    const scope=state.project ? project({cwd:state.project})||state.project : t('全部项目','All projects');
    describe(ui.name,scope,'ChevronDown');
    ui.name.setAttribute('aria-label',t('切换项目','Switch project')+' · '+(state.project||scope));
    const faults=board.filtered('','attention').length;
    ui.attention.hidden=!faults;
    const filtering=overview&&!!state.query;
    ui.attention.dataset.filtering=String(filtering);
    describe(ui.attention,(filtering?t('筛选前 ','Unfiltered: '):'')+faults+t(' 项需关注',faults===1?' alert':' alerts'),'TriangleAlert');
    ui.attention.setAttribute('aria-description',filtering?t('清除筛选并查看当前范围的所有提醒','Clear filters and show all alerts in scope'):'');
    const info=[waitingForProject?t('暂时无法获取宿主项目，正在重试','Workspace unavailable. Retrying…'):null,
      receipts.temporary?t('宿主未允许保存，已读状态仅在当前面板有效','Storage unavailable. Read status applies only to this panel.'):null,
      state.denied?t('任务不可用或授权已失效，已清除相关内容','Task unavailable or access revoked. Content cleared.'):null,
      state.retained&&overview&&!board.filtered().some(j=>j.jobId===state.retained)?t('已保留当前详情，本轮未在列表中显示','Keeping details for a turn outside this list'):null,
      state.error?t('读取失败，已保留上次记录','Read failed. Last view retained.'):null,
      catalog?.partial?t('部分记录不可用','Catalog incomplete'):null,
      catalog?.hasMore?t('按最近 '+jobs.length+' 轮汇总','Grouped from latest '+jobs.length+' turns'):null,
      state.pendingHost?t('等待宿主指定任务','Waiting for requested task'):null].filter(Boolean).join(' · ');
    ui.status.hidden=!info;setText(ui.notice,info);
    ui.notice.title=lang==='zh'&&catalog?catalogNotice(catalog)||info:info;
    ui.catalog.hidden=!overview;
    if(overview){
      drawCatalog();
      ui.catalog.style.height=folded||ui.handle.hidden?'auto':split!=null?split+'%':ui.rows.childElementCount===1?'auto':'42%';
    }
    else if(ui.rows.childElementCount)ui.rows.textContent='';
    // Detach before hiding the container so save() still sees its scroll position.
    for(const [id,item] of mounted)if(!ids.includes(id)){item.dispose();mounted.delete(id)}
    ui.panes.hidden=!ids.length;
    ui.blank.hidden=!!ids.length||(overview&&!ui.noRows.hidden);
    setText(ui.blank,!catalog&&!state.error?t('正在连接…','Connecting…'):jobs.length?t('选择任务查看详情','Choose a task'):t('暂无可读任务','No available tasks'));
    ui.panes.style.gridTemplateColumns='repeat('+Math.max(1,ids.length)+',minmax(0,1fr))';
    for(const [index,id] of ids.entries()){
      const p=board.pane(id);
      p.job=jobs.find(j=>j.jobId===id)||p.job;
      if(!mounted.has(id))mounted.set(id,makePanel(id));
      const item=mounted.get(id);
      if(ui.panes.children[index]!==item.panel)ui.panes.insertBefore(item.panel,ui.panes.children[index]||null);
      item.draw();
      item.reflow();
    }
  }
  function setLanguage(locale){
    const next=/^en(?:[-_]|$)/i.test(locale)?'en':'zh';
    if(ui&&lang===next)return;
    lang=next;root.lang=lang;
    clearPanels();build();render();
  }
  function setTheme(value){
    theme=['light','dark'].includes(value)?value:'auto'; applyTheme();
  }
  function setVisible(value){
    visible=!!value;
    controls.visible(visible&&!doc.hidden);
    if(!visible||doc.hidden){clearPanels();if(ui.dialog.open)closeDialog()}
    else render();
  }
  function resize(){
    const capacity=columnCapacity(root.clientWidth);
    if(state.capacity!==capacity){state.capacity=capacity;refreshLayout(true)}
  }
  root.classList.add('collab-monitor');
  state.capacity=columnCapacity(root.clientWidth);
  setLanguage(api.language);
  setTheme(api.theme);
  const observer=new win.ResizeObserver(resize);observer.observe(root);
  listen(doc,'visibilitychange',()=>setVisible(visible));
  win.addEventListener?.('storage',e=>{if(receipts.invalidate(e.key))render()},{signal:listeners.signal});
  listen(win.matchMedia('(prefers-color-scheme: light)'),'change',applyTheme);
  listen(doc,'selectionchange',()=>{
    const selection=root.getRootNode().getSelection?.()??doc.getSelection();
    if(!selection?.isCollapsed)for(const item of mounted.values())if(item.scroll.contains(selection?.anchorNode))item.suspend();
  });
  listen(root,'keydown',event=>{
    if(ui.dialog.open)return;
    if(event.key==='Escape'&&state.focus)focusJob('');
    if(event.key==='/'&&!event.target.matches('input')){event.preventDefault();showSearch()}
  });
  setVisible(visible);
  return {setVisible,setTheme,setLanguage,setProject,
    openProject(value){hostProject=monitorPath(value);openProject(hostProject)},
    select:controls.select,
    refresh:controls.refresh,
    dispose(){disposed=true;projectList?.abort();controls.dispose();listeners.abort();observer.disconnect();clearPanels();root.textContent=''}};
}

