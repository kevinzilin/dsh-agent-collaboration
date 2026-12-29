import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitorClient } from './client-entry.js';

function register(plugin, call) {
  const cleanups = [], disposed = [];
  let guide, panel, dictionaries, reads;
  let language = 'zh';
  const t = key => dictionaries[language][key];
  plugin.apply({
    effect(fn) { cleanups.push(fn()); },
    locale: {
      bind: () => t,
      register(namespace, dict) {
        assert.equal(namespace, 'collaborationMonitor');
        dictionaries = dict;
        return () => disposed.push('locale');
      },
    },
    sidebarRightTabs: { register(definition) {
      assert.equal(definition.kind, 'collaboration-monitor');
      guide = definition.guide[0];
      return () => disposed.push('tab');
    } },
    slots: {
      inject(name, fn) { assert.equal(name, 'sidebar.right.pane.tab'); return fn(); },
      register(definition, Component) {
        assert.equal(definition.key, '@local/agent-collaboration/monitor');
        assert.equal(definition.locale, 'collaborationMonitor');
        ({ reads } = definition.inject());
        panel = Component;
        return () => disposed.push('slot');
      },
    },
    connection: { rpc: { call } },
  });
  return {
    guide, panel, reads, t, dictionaries, setLanguage(next) { language = next; },
    dispose() { cleanups.reverse().forEach(fn => fn()); assert.deepEqual(disposed, ['slot', 'tab', 'locale']); },
  };
}

test('monitor registers localized owner resources lazily', () => {
  const host = register(createMonitorClient({}, null, ''), () => assert.fail('registration must not read history'));
  assert.equal(typeof host.panel, 'function');
  assert.deepEqual(Object.keys(host.dictionaries.zh).sort(), Object.keys(host.dictionaries.en).sort());
  assert.equal(host.guide.id, 'monitor');
  assert.equal(host.guide.title(), '协作');
  host.setLanguage('en');
  assert.equal(host.guide.title(), 'Collaboration');
  host.dispose();
});

test('adapter exposes only the five owner RPC reads with their original payload and abort signal', async () => {
  const calls = [];
  let denied = false;
  const host = register(createMonitorClient({}, null, ''), async (...args) => {
    calls.push(args);
    return denied ? { ok: false, error: { code: 'monitor/forbidden', message: 'PRIVATE' } }
      : { ok: true, value: { page: calls.length } };
  });
  const jobId = 'job-11111111-1111-4111-8111-111111111111';
  const examples = {
    list: { limit: 100, cwd: '/project' }, events: { jobId, afterSeq: 20, limit: 50 }, conversation: { jobId, afterSeq: 92, limit: 50 },
    text: { jobId, seq: 9, offset: 0, limit: 32768 }, result: { jobId, offset: 32768, limit: 32768 },
  };
  assert.deepEqual(Object.keys(host.reads).sort(), Object.keys(examples).sort());
  const signal = new AbortController().signal;
  for (const [endpoint, args] of Object.entries(examples)) {
    const value = await host.reads[endpoint](args, signal);
    assert.deepEqual(value, { page: calls.length });
    assert.deepEqual(calls.at(-1), ['/api', 'collaboration-monitor/' + endpoint, args, signal]);
    assert.equal(calls.at(-1)[3], signal);
  }
  denied = true;
  await assert.rejects(host.reads.list(examples.list, signal), { code: 'monitor/forbidden', message: 'Read failed' });
  host.dispose();
});

test('the sidebar binds reads to the current DSH session and only remounts on a session switch', async () => {
  let colorScheme = 'only dark', themeChanged;
  const doc = {
    createElement: tag => ({ tag }), documentElement: {},
    defaultView: {
      getComputedStyle(host) { assert.equal(host, node); return { colorScheme }; },
      MutationObserver: class {
        constructor(callback) { themeChanged = callback; }
        observe(root, options) { assert.equal(root, doc.documentElement); assert.equal(options.attributes, true); }
        disconnect() { themeChanged = null; }
      },
    },
  };
  const node = {
    ownerDocument: doc,
    attachShadow({ mode }) {
      assert.equal(mode, 'open');
      assert.equal(this.shadowRoot, undefined);
      return this.shadowRoot = { replaceChildren(...children) { this.children = children; } };
    },
  };
  // Minimal hook host. It commits the ref before effects and tracks dependencies.
  const refs = [], effects = [];
  let refIndex, effectIndex;
  const React = {
    createElement(tag, props) { assert.equal(tag, 'div'); props.ref.current = node; },
    useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
    useEffect(run, deps) {
      const index = effectIndex++;
      const previous = effects[index];
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) effects[index] = { run, deps, cleanup: previous?.cleanup };
    },
  };
  const visibility = [], languages = [], themes = [], projects = [], requests = [], initialProjects = [];
  let sessionId = 'one', current = '/active';
  let disposals = 0, list;
  const host = register(createMonitorClient(React, (root, options) => {
    initialProjects.push(options.project);
    const [style, body] = node.shadowRoot.children;
    assert.equal(body, root);
    assert.equal(style.tag, 'style');
    assert.equal(style.textContent, 'fixture');
    themes.push(options.theme);
    assert.equal(options.visible, false);
    assert.equal(options.language, host.t('language'));
    list = options.list;
    return {
      setProject(value) { projects.push(value); },
      setVisible(value) { visibility.push(value); }, setLanguage(value) { languages.push(value); },
      setTheme(value) { themes.push(value); },
      dispose() { disposals++; },
    };
  }, 'fixture'), async (_channel, _method, args) => {
    requests.push(args);
    return { ok: true, value: { dispatchProject: '/target' } };
  });
  const tab = { visible: true, signal: new AbortController().signal };
  function render() {
    refIndex = effectIndex = 0;
    host.panel({
      sessionId, useTabInfo: () => ({ tab }), t: host.t, reads: host.reads,
      useProjection(key) { assert.equal(key, 'workingDirectory'); return current; },
      useSessions: select => select({ byId: { one: { cwd: '/created' } } }),
      useWorkspaces: select => select({ items: [
        { sessionIds: ['one'], path: '/other' }, { sessionIds: ['two', 'three'], path: '/workspace' },
      ] }),
    });
    for (const effect of effects) if (effect.run) {
      effect.cleanup?.();
      effect.cleanup = effect.run();
      delete effect.run;
    }
  }
  const unmount = () => effects.splice(0).forEach(effect => effect.cleanup?.());
  render();
  assert.deepEqual(await list({ cwd: '/active' }, tab.signal), { dispatchProject: '/target' });
  await list({ projectsOnly: true }, tab.signal);
  assert.deepEqual(requests, [{ cwd: '/active', hostSessionId: 'one' }, { projectsOnly: true }]);
  current = '/changed'; render();
  current = undefined; render();
  tab.visible = false; render();
  assert.deepEqual(initialProjects, ['/active']);
  assert.deepEqual(visibility.splice(0), [true, false]);
  sessionId = 'two'; render();
  tab.visible = true; render();
  await list({ cwd: '/workspace' }, tab.signal);
  sessionId = 'three'; render();
  await list({ cwd: '/workspace' }, tab.signal);
  assert.deepEqual(requests.slice(-2).map(r => r.hostSessionId), ['two', 'three']);
  assert.equal(disposals, 2);
  assert.deepEqual(visibility.splice(0), [false, true, true]);
  assert.deepEqual(languages.splice(0), ['zh', 'zh', 'zh']);
  assert.deepEqual(themes.splice(0), ['dark', 'dark', 'dark']);
  sessionId = 'unknown'; render();
  host.setLanguage('en'); render();
  colorScheme = 'light'; themeChanged();
  colorScheme = 'dark light'; themeChanged();
  const previous = new AbortController();
  tab.signal = previous.signal; render();
  const controller = new AbortController();
  tab.signal = controller.signal; render();
  previous.abort();
  controller.abort();
  assert.deepEqual(languages, ['zh', 'en']);
  assert.deepEqual(projects, ['/active', '/changed', '/created', '/workspace', '/workspace', '']);
  assert.deepEqual(themes, ['dark', 'light', 'auto']);
  assert.deepEqual(visibility, [true, true, true, false]);
  assert.deepEqual(initialProjects, ['/active', '/workspace', '/workspace', '']);
  unmount();
  assert.equal(disposals, 4);
  assert.equal(themeChanged, null);
  assert.deepEqual(node.shadowRoot.children, []);
  assert.equal(visibility.length, 4);
  render();
  assert.equal(visibility.at(-1), false);
  unmount();
  assert.equal(disposals, 5);
  host.dispose();
});
