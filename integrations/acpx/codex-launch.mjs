import { configureCodexLaunch } from './codex-launch-config.mjs';
import { resolveCodexLaunchPaths } from './runtime-paths.mjs';
// Shared launch target for DSH and Antigravity. Keep stdout exclusively ACP JSON-RPC.
const { codexPath, adapterUrl } = resolveCodexLaunchPaths();
process.env.CODEX_PATH = codexPath;
// Preserve native login/config; only isolate the two MCP startup dependencies.
process.env.CODEX_CONFIG = JSON.stringify(configureCodexLaunch(process.env.CODEX_CONFIG || '{}'));
await import(adapterUrl);
