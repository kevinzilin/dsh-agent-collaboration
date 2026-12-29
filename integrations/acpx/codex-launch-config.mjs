// Pure configuration transform: importing this module never starts an adapter
// and never reads or changes process.env, native login, or user configuration.
export function configureCodexLaunch(value = '') {
  const configured = typeof value === 'string' ? JSON.parse(value || '{}') : value;
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!object(configured)) throw new TypeError('CODEX_CONFIG must be a JSON object');
  if (configured.mcp_servers !== undefined && !object(configured.mcp_servers)) throw new TypeError('mcp_servers must be an object');
  const result = structuredClone(configured);
  const servers = result.mcp_servers ?? {};
  for (const name of ['node_repl', 'openaiDeveloperDocs', 'dsh', 'codex-antigravity']) {
    const key = `mcp_servers.${name}`;
    for (const server of [servers[name], result[key]]) {
      if (server !== undefined && !object(server)) throw new TypeError(`${key} must be an object`);
    }
    // codex-acp expands dotted overrides after the nested table, including a
    // whole-server override. Do not let either form turn the reverse MCP on.
    servers[name] = { ...servers[name], ...result[key], enabled: false };
    delete result[key];
    delete result[`${key}.enabled`];
    delete servers[`${name}.enabled`];
    // Codex validates transport even for disabled servers. The project uses
    // stdio; an inert placeholder also works before dsh has been installed.
    if ((name === 'dsh' || name === 'codex-antigravity') && !['command', 'url'].some(field => Object.hasOwn(servers[name], field) || Object.hasOwn(result, `${key}.${field}`))) {
      servers[name].command = '';
    }
  }
  // Isolate MSIX desktop notify hooks (e.g. WindowsApps codex-computer-use.exe)
  // that fail with missing package identity under the standalone npm Codex CLI.
  if (result.notify === undefined) result.notify = [];
  return { ...result, mcp_servers: servers };
}
