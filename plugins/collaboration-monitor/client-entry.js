// Serialized into the lazy DSH client factory by scripts/build-monitor-client.mjs.
// Keep this function self-contained. The Host supplies React and owner RPC.
export function createMonitorClient(React, mountMonitor, styles) {
  const h = React.createElement;
  const namespace = 'collaborationMonitor';
  const id = '@local/agent-collaboration/monitor';
  const dictionaries = {
    en: { title: 'Collaboration', description: 'Read public tasks and replies', language: 'en' },
    zh: { title: '协作', description: '查看公开任务与回复', language: 'zh' },
  };

  function Icon() {
    return h('svg', { width: 20, height: 20, viewBox: '0 0 36 36', 'aria-hidden': true },
      h('path', { d: 'M8 9h14v10H12l-4 4V9zm6 15h10l4 4V14', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinejoin: 'round' }));
  }

  function Panel({ sessionId, useProjection, useSessions, useWorkspaces, useTabInfo, t, reads }) {
    const { visible, signal } = useTabInfo().tab;
    // Match DSH's ProjectRow, including the interval before its projection arrives.
    const current = useProjection('workingDirectory');
    const createdIn = useSessions(snapshot => snapshot.byId[sessionId]?.cwd);
    const workspace = useWorkspaces(snapshot => snapshot.items.find(item => item.sessionIds.includes(sessionId))?.path);
    const project = current ?? createdIn ?? workspace ?? '';
    const host = React.useRef(null);
    const monitor = React.useRef(null);
    const language = t('language');
    React.useEffect(() => {
      // Strict Mode may run effects twice on the same element.
      const node = host.current;
      const doc = node.ownerDocument;
      const win = doc.defaultView;
      const hostTheme = () => {
        const scheme = win.getComputedStyle(node).colorScheme.replace(/\bonly\b/, '').trim();
        return scheme === 'dark' || scheme === 'light' ? scheme : 'auto';
      };
      const shadow = node.shadowRoot ?? node.attachShadow({ mode: 'open' });
      const style = doc.createElement('style');
      style.textContent = styles;
      const root = doc.createElement('div');
      shadow.replaceChildren(style, root);
      // Two DSH sessions can share a working directory but dispatch to different
      // projects. Scope both the polling lifetime and manual selections to the tab.
      const instance = mountMonitor(root, {
        ...reads, language, project, theme: hostTheme(), visible: false,
        list: (args, signal) => reads.list(args.projectsOnly ? args : { ...args, hostSessionId: sessionId }, signal),
      });
      const theme = new win.MutationObserver(() => instance.setTheme(hostTheme()));
      theme.observe(doc.documentElement, { attributes: true });
      monitor.current = instance;
      return () => {
        theme.disconnect();
        instance.dispose();
        monitor.current = null;
        shadow.replaceChildren();
      };
    }, [reads, sessionId]);
    React.useEffect(() => { monitor.current.setProject(project); }, [reads, sessionId, project]);
    React.useEffect(() => { monitor.current.setLanguage(language); }, [reads, sessionId, language]);
    React.useEffect(() => {
      // mountMonitor owns document visibility. DSH additionally hides whole tabs.
      const sync = () => monitor.current.setVisible(Boolean(visible && !signal.aborted));
      sync();
      signal.addEventListener('abort', sync);
      return () => signal.removeEventListener('abort', sync);
    }, [reads, sessionId, visible, signal]);
    return h('div', { ref: host, style: { width: '100%', height: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden' } });
  }

  return {
    inject: ['slots', 'locale', 'sidebarRightTabs', 'connection'],
    apply(ctx) {
      const t = ctx.locale.bind(namespace);
      const read = endpoint => async (args, signal) => {
        const response = await ctx.connection.rpc.call('/api', `collaboration-monitor/${endpoint}`, args, signal);
        if (!response.ok) throw Object.assign(new Error('Read failed'), { code: response.error?.code });
        return response.value;
      };
      const reads = {
        list: read('list'), events: read('events'), conversation: read('conversation'),
        text: read('text'), result: read('result'),
      };
      ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'collaboration-monitor: dictionaries');
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id, kind: 'collaboration-monitor', title: () => t('title'),
        guide: [{ id: 'monitor', order: 40, title: () => t('title'), description: () => t('description'), icon: Icon }],
      }), 'collaboration-monitor: tab');
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab', key: id, locale: namespace, inject: () => ({ reads }),
      }, Panel)), 'collaboration-monitor: body');
    },
  };
}
