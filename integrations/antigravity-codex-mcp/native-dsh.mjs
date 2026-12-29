// Preserve the original AG import path and defaults; the Codex entry explicitly
// selects its own caller at construction, never via wire arguments.
export { nativeDshTools, createNativeDshTools, loadNativeDshService } from '../collaboration-mcp-core/native-dsh.mjs';
