import { prepareWindowsEnvironment } from './windows-environment.mjs';
import { configureCodexLaunch } from './codex-launch-config.mjs';
import { resolveCodexLaunchPaths } from './runtime-paths.mjs';
// Shared launch target for DSH and Antigravity. Keep stdout exclusively ACP JSON-RPC.
const { codexPath, adapterUrl } = resolveCodexLaunchPaths();
prepareWindowsEnvironment();
process.env.CODEX_PATH = codexPath;
// Preserve native login/config. Do not let ACP-requested servers replace the
// disabled local entries (codex-acp's conflict filtering is opt-out).
process.env.DISABLE_MCP_CONFIG_FILTERING = 'false';
process.env.CODEX_CONFIG = JSON.stringify(configureCodexLaunch(process.env.CODEX_CONFIG || '{}'));
await import(adapterUrl);
