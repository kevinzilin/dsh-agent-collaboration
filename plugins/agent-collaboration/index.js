// Only the package root loads the web client. The other Host entries have
// separate Cordis lifetimes and diagnostics under the same DSH bundle.
export { name, inject, apply } from '../collaboration-monitor/index.js';
