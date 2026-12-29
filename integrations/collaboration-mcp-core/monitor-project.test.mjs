import test from 'node:test';
import assert from 'node:assert/strict';
import { monitorWorkspace } from './monitor.mjs';
import { monitorPath, singleProject, inMonitorProject } from '../collab-core/monitor-project.mjs';

test('only a single absolute local root selects a project; comparison is for display only',()=>{
  assert.equal(singleProject(['file:///D:/%E9%A1%B9%E7%9B%AE%20B']),'D:/项目 B');
  assert.equal(singleProject('["/tmp/work"]'),'/tmp/work');
  for (const paths of [[],['/a','/b'],['relative'],['file:///a%00b'],['https://example.com']]) assert.equal(singleProject(paths),'');
  assert.equal(monitorPath('file://different-host/a'),'');
  assert.equal(inMonitorProject({cwd:'D:\\code\\one'},'d:/CODE/one/'),true);
  assert.equal(inMonitorProject({cwd:'D:/code/one-copy'},'D:/code/one'),false);
  assert.equal(inMonitorProject({cwd:'/WORK'},'/work'),false);
  assert.equal(inMonitorProject({cwd:'/work',transport:'desktop-bridge'},'/work'),false);
});

function workspaceFixture() {
  const requests=[];
  let now=0;
  const w=monitorWorkspace(req=>requests.push(req),()=>now);
  const notify=(method,params)=>w.receive({jsonrpc:'2.0',method,params});
  const snapshot=(args={},value={},_meta)=>w.snapshot({name:'collab_app_snapshot',arguments:args,_meta},value);
  const reply=(i,body)=>w.receive({jsonrpc:'2.0',id:requests[i].id,...body});
  const respond=(i,...uris)=>reply(i,{result:{roots:uris.map(uri=>({uri}))}});
  const start=()=>{
    notify('initialize',{capabilities:{roots:{listChanged:true}}});
    notify('notifications/initialized');
  };
  return {w,requests,notify,start,snapshot,reply,respond,advance:ms=>{now+=ms}};
}

const unavailable={hostProjectUnavailable:true};

test('MCP project follows changed roots only for the advertising connection and ignores late replies',()=>{
  const {w,requests,notify,start,snapshot,respond}=workspaceFixture();
  notify('notifications/initialized');
  assert.equal(requests.length,0);
  assert.deepEqual(snapshot(),{});
  start();
  assert.deepEqual(snapshot(),unavailable);
  respond(0,'file:///a');
  assert.equal(snapshot().hostProject,'/a');
  notify('notifications/roots/list_changed');
  assert.deepEqual(snapshot(),unavailable);
  notify('notifications/roots/list_changed');
  respond(2,'file:///b');
  respond(1,'file:///a');
  assert.equal(snapshot().hostProject,'/b');
  assert.deepEqual(w.snapshot({name:'collab_app_events'},{}),{});
  notify('notifications/roots/list_changed');
  respond(3,'file:///a','file:///b');
  assert.equal(snapshot().hostProject,'');
  notify('notifications/roots/list_changed');
  respond(4);
  assert.equal(snapshot().hostProject,'');
});

test('failed and malformed roots invalidate the previous project and retry only on ordinary polling',()=>{
  for(const body of [{error:{code:-32603,message:'private'}},{result:{}},{result:{roots:[{}]}}]){
    const {start,notify,requests,snapshot,reply,respond,advance}=workspaceFixture();
    start();
    respond(0,'file:///old');
    notify('notifications/roots/list_changed');
    reply(1,body);
    const page={jobs:[{jobId:'example'}],hasMore:true};
    assert.deepEqual(snapshot({},page),{...page,...unavailable});
    assert.deepEqual(snapshot({cwd:'/manual'},page),{...page,hostProjectUnavailable:true});
    assert.equal(requests.length,2);
    advance(1000);
    assert.equal(snapshot({jobId:'example'},page),page);
    assert.equal(snapshot({projectsOnly:true},page),page);
    assert.deepEqual(snapshot({},page,{'antigravity.google/workspace_paths':['/hint']}),{...page,hostProject:'/hint'});
    assert.equal(requests.length,2);
    assert.deepEqual(snapshot({},page),{...page,...unavailable});
    assert.deepEqual(snapshot({},page),{...page,...unavailable});
    assert.equal(requests.length,3);
    respond(2,'file:///new');
    assert.deepEqual(snapshot({},page),{...page,hostProject:'/new'});
    assert.equal(snapshot({projectsOnly:true},page),page);
    assert.equal(snapshot({jobId:'example'},page),page);
  }
});

test('hung roots expire without timers and late successes cannot replace a retry',()=>{
  const {start,requests,snapshot,respond,advance}=workspaceFixture();
  start();
  advance(4999);
  assert.deepEqual(snapshot(),unavailable);
  assert.equal(requests.length,1);
  advance(1);
  respond(0,'file:///expired');
  assert.deepEqual(snapshot(),unavailable);
  assert.equal(requests.length,2);
  advance(5000);
  assert.deepEqual(snapshot(),unavailable);
  assert.equal(requests.length,3);
  respond(1,'file:///expired');
  assert.deepEqual(snapshot(),unavailable);
  respond(2,'file:///current');
  assert.equal(snapshot().hostProject,'/current');
});
