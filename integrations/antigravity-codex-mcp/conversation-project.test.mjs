import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitorWorkspace } from '../collaboration-mcp-core/monitor.mjs';
import { conversationProject } from './conversation-project.mjs';

test('manual side panel resolves the exact conversation on each poll without reading transcript fields', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ag-panel-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file = join(dir,'summary.db');
  const lookup = id => conversationProject(id,file);
  const workspace = monitorWorkspace(()=>assert.fail('no roots advertised'));
  const snapshot = (id,args={},meta={}) => workspace.snapshot({
    name:'collab_app_snapshot', arguments:args, _meta:{'antigravity.google/conversation_id':id,...meta}
  },{},lookup);
  const pending = {hostProjectUnavailable:true};
  assert.deepEqual(snapshot('first'),pending);
  assert.deepEqual(await readdir(dir),[]);
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) return t.skip('local conversation index requires node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)');
    const set = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)');
    set.run('first','["file:///d%3A/code/%E9%A1%B9%E7%9B%AE"]');
    set.run('second','["file:///work/B"]');
    assert.deepEqual(snapshot('first'),{hostProject:'d:/code/项目'});
    assert.deepEqual(snapshot('second'),{hostProject:'/work/B'});
    assert.deepEqual(snapshot('first'),{hostProject:'d:/code/项目'});
    assert.deepEqual(snapshot('missing'),pending);
    assert.deepEqual(snapshot('missing',{}, {'antigravity.google/workspace_paths':['/direct']}),{hostProject:'/direct'});
    assert.deepEqual(snapshot('first',{projectsOnly:true}),{});
    assert.deepEqual(snapshot('first',{jobId:'job'}),{});
    set.run('first','bad');
    assert.deepEqual(snapshot('first'),pending);
    set.run('first','["file:///work/A","file:///work/B"]');
    assert.deepEqual(snapshot('first'),{hostProject:''});
    set.run('first','["file:///work/C"]');
    assert.deepEqual(snapshot('first'),{hostProject:'/work/C'});
  } finally { db.close(); }
});
