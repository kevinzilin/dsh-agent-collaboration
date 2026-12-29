import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { buildAgentClient } from '../../scripts/build-monitor-client.mjs';

const read = async file => (await readFile(new URL(file, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
const manifest = JSON.parse(await read('./package.json'));

test('one DSH bundle owns all four Host entries with independent services', async () => {
  const patch = await read(manifest.dsh.bundle.patch);
  const entries = [...patch.matchAll(/name: '([^']+)'/g)].map(match => match[1]);
  assert.equal(entries.filter(id => id === manifest.name).length, 1);
  const modules = await Promise.all(entries.map(id => import(id)));
  assert.deepEqual(modules.map(m => m.name).sort(),
    ['collaboration-monitor', 'desktop-collaboration-bridge', 'external-agent-routing', 'persistent-external-agents']);
  assert.deepEqual(modules[entries.indexOf(manifest.name)].inject, ['connection']);
  for (const module of modules) assert.equal(typeof module.apply, 'function');
  assert.equal(JSON.parse(await read('./locale/zh.json')).meta.title, 'Agent 协作');
});

test('one lazy client registers two independent sidebar tabs without granting access', async () => {
  const source = await read(manifest.exports['./client']);
  assert.ok(source === await buildAgentClient(), 'Rebuild with node scripts/build-monitor-client.mjs');
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|\.innerHTML\s*=|\bfetch\(|\bimport\s*\(/);
  const bundles = [], disposers = [], calls = [];
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => bundles.push(entry) } } });
  assert.deepEqual(bundles.map(b => b.id), [manifest.name]);
  const client = bundles[0].factory(name => { assert.equal(name, 'react'); return {}; });
  const tabs = new Map(), slots = new Map(), dictionaries = new Map();
  const add = (table, key, value) => {
    assert.ok(!table.has(key));
    table.set(key, value);
    return () => table.delete(key);
  };
  client.apply({
    effect: fn => disposers.push(fn()),
    locale: { bind: ns => key => dictionaries.get(ns).zh[key], register: (ns, dict) => add(dictionaries, ns, dict) },
    sidebarRightTabs: { register: tab => add(tabs, tab.id, tab) },
    slots: { inject: (_, fn) => fn(), register: slot => add(slots, slot.key, slot) },
    connection: { rpc: { call: async (_, method) => { calls.push(method); return { ok: true }; } } },
  });
  const panels = Object.fromEntries([...tabs].map(([id, tab]) => [tab.kind, slots.get(id).inject('session')]));
  assert.deepEqual([...tabs.values()].map(t => t.title()), ['协作', '桌面配对']);
  assert.deepEqual(calls, []);
  const monitor = panels['collaboration-monitor'];
  assert.deepEqual(Object.keys(monitor), ['reads']);
  await monitor.reads.list({});
  await panels['desktop-collaboration-pairing'].call('status', {});
  assert.deepEqual(calls, ['collaboration-monitor/list', 'desktop-collaboration-owner/status']);
  disposers.reverse().forEach(fn => fn());
  assert.equal(tabs.size + slots.size + dictionaries.size, 0);
});
