import { dirname } from 'node:path';
import * as persistent from '../persistent-agents/index.js';

export const { name, inject } = persistent;
export async function apply(ctx, config = {}) {
  return persistent.apply(ctx, {
    runtimeDir: dirname(ctx.profileContext.installAnchor),
    node: config.node ?? process.env.DSH_NODE_EXECUTABLE ?? process.execPath,
  });
}
