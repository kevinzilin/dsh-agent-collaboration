// Pure configuration transform: importing this module never starts an adapter
// and never reads or changes process.env, native login, or user configuration.
export function configureCodexLaunch(value = {}) {
  const configured = typeof value === 'string' ? JSON.parse(value || '{}') : value;
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!object(configured)) throw new TypeError('CODEX_CONFIG must be a JSON object');
  if (configured.mcp_servers !== undefined && !object(configured.mcp_servers)) throw new TypeError('mcp_servers must be an object');
  const result = structuredClone(configured);
  const servers = result.mcp_servers ?? {};
  for (const name of ['node_repl', 'openaiDeveloperDocs']) {
    if (servers[name] !== undefined && !object(servers[name])) throw new TypeError(`mcp_servers.${name} must be an object`);
    servers[name] = { ...servers[name], enabled: false };
    delete result[`mcp_servers.${name}.enabled`];
  }
  return { ...result, mcp_servers: servers };
}
