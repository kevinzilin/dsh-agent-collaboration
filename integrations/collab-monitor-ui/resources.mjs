import { readFile } from 'node:fs/promises';

export const RESOURCE_URI = 'ui://collab/monitor.html';
const title = '协作监控';
export const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
export const resourceMeta = Object.freeze({ ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } });
// Antigravity entrypoints belong to the opener TOOL, not the resource.
// Confirmed in fixed reference c9801bf263fd4956264d436d54c8e6b86eb3230b/run_server.py.
export const monitorToolMeta = Object.freeze({
  ui: { resourceUri: RESOURCE_URI },
  'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title }] },
});

// Codex discovers both launch surfaces from tools/list before any conversation.
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#51467c"/><path d="m5 11 11-6 11 6-11 6zM5 16l11 6 11-6M5 21l11 6 11-6" fill="none" stroke="#f3f3f9" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const codexMonitorPresentation = Object.freeze({
  title,
  icons: [{ src: 'data:image/svg+xml;base64,' + Buffer.from(icon).toString('base64'), mimeType: 'image/svg+xml', sizes: ['any'] }],
  _meta: {
    ui: { resourceUri: RESOURCE_URI },
    'openai/ui': {
      entrypoints: [{ type: 'global' }, { type: 'thread' }],
      preferredModelDisplayMode: 'fullscreen',
    },
  },
});
export const resources = Object.freeze([{
  uri: RESOURCE_URI, name: title, description: '只读查看协作任务的公开对话与执行活动；不发送、审批或取消任务。',
  mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta,
}]);

export async function readResource(uri) {
  if (uri !== RESOURCE_URI) throw Object.assign(new Error('Unknown collaboration UI resource'), { code: -32602 });
  return { contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await renderHtml(), _meta: resourceMeta }] };
}

// One resource read always returns one complete build, including styles and bridge.
export function renderHtml() {
  return readFile(new URL('template.html', import.meta.url), 'utf8');
}
