import { dirname } from 'node:path';
import * as bridge from '../desktop-collaboration-bridge/index.js';

export const name = bridge.name;
export const inject = [...bridge.inject, 'profileContext'];
export async function apply(ctx, config, dependencies) {
  return bridge.apply(ctx, { ...config, runtimeDir: dirname(ctx.profileContext.installAnchor) }, dependencies);
}
