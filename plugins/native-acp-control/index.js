import { Socket } from 'node:net';
import { createNativeControl, serveControl } from './runtime.mjs';

export const name = 'native-acp-control';
export const inject = ['profileContext', 'agents', 'permissionPresets', 'sandboxPolicy', 'approval', 'sessions', 'jobs', 'subagents'];

/** Launch-only Host plugin. The private inherited pipe is the authority, not model input. */
export function apply(ctx) {
  if (ctx.profileContext.name !== 'acp') throw new Error('native-acp-control requires the acp profile');
  if (process.env.DSH_ACP_CONTROL_FD !== '3') throw new Error('native-acp-control requires private inherited descriptor 3');
  let permissionModes;
  try { permissionModes = JSON.parse(process.env.DSH_ACP_ALLOWED_PERMISSION_MODES ?? 'null'); }
  catch { throw new Error('native-acp-control requires a valid trusted mode allowlist'); }
  // Pipe handlers run outside Cordis injection dispatch; capture services while apply owns it.
  const native = { profileContext: ctx.profileContext, agents: ctx.agents, permissionPresets: ctx.permissionPresets, sandboxPolicy: ctx.sandboxPolicy, approval: ctx.approval, sessions: ctx.sessions, jobs: ctx.jobs, subagents: ctx.subagents,
    // Optional: a missing/unsupported shell must not break bind/get/configure.
    getShell: () => ctx.get('shell'), workingDirectory: ctx.get('workingDirectory') };
  const control = createNativeControl({ ctx: native, permissionModes, toolGuard: process.env.DSH_ACP_TOOL_GUARD });
  ctx.on('session/event', control.observeTurn);
  const stream = new Socket({ fd: 3, readable: true, writable: true });
  const dispose = serveControl(stream, control);
  ctx.effect(() => dispose, 'native-acp-control.private-pipe');
  ctx.provide('nativeAcpControlReady', { ready: true });
}
