import { readFile } from 'node:fs/promises';

export const RESOURCE_URI = 'ui://collab/monitor.html';
export const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
export const resourceMeta = Object.freeze({ ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } });
// Antigravity entrypoints belong to the opener TOOL, not the resource.
// Confirmed in fixed reference c9801bf263fd4956264d436d54c8e6b86eb3230b/run_server.py.
export const monitorToolMeta = Object.freeze({
  ui: { resourceUri: RESOURCE_URI },
  'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: '协作监控' }] },
});
export const resources = Object.freeze([{
  uri: RESOURCE_URI, name: '协作监控', description: '只读查看协作任务的公开对话与执行活动；不发送、审批或取消任务。',
  mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta,
}]);

/** Produce one self-contained HTML resource; no build step, npm, HTTP server, or external imports. */
export async function renderHtml() {
  const [template, runtime, app] = await Promise.all(['template.html', 'runtime.mjs', 'app.mjs'].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  const script = runtime.replace(/^export /gm, '') + '\n' + app.replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '') + '\nstartMonitor();\n';
  // Avoid premature HTML script closure even if a future static string contains one.
  return template.replace('/* COLLAB_MONITOR_BUNDLE */', script.replace(/<\/script/gi, '<\\/script'));
}
export async function readResource(uri) {
  if (uri !== RESOURCE_URI) throw Object.assign(new Error('Unknown collaboration UI resource'), { code: -32602 });
  return { contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await renderHtml(), _meta: resourceMeta }] };
}
