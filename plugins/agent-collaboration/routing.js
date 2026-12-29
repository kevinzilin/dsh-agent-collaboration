import { dirname } from 'node:path';
import * as routing from '../external-agent-routing/index.js';

export const name = routing.name;
export const inject = [...routing.inject, 'profileContext'];
export async function apply(ctx, config = {}) {
  return routing.apply(ctx, {
    runtimeDir: dirname(ctx.profileContext.installAnchor),
    runTimeoutMs: config.runTimeoutMs,
    backends: {
      codex: {
        command: config.node ?? process.env.DSH_NODE_EXECUTABLE ?? process.execPath,
        args: config.codexArgs ?? [], permission: 'reject', env: { ELECTRON_RUN_AS_NODE: '1' },
      },
      antigravity: {
        command: config.antigravity ?? process.env.AGY_EXECUTABLE,
        args: ['acp'], permission: config.antigravityPermission ?? 'reject', env: {},
      },
    },
  });
}
