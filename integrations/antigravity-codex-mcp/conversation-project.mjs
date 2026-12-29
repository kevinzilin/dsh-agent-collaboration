import { homedir } from 'node:os';
import { join } from 'node:path';
import { singleProject } from '../collab-core/monitor-project.mjs';

// A manual aux-pane launch carries a conversation ID but no tool arguments.
// Resolve only that conversation's workspace. Do not retain a connection or
// cache a path across polls: an existing conversation can change workspaces.
export function conversationProject(id, file = join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db')) {
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?').get(id);
      if (!row) return undefined;
      const roots = JSON.parse(row.workspace_uris);
      return Array.isArray(roots) ? singleProject(roots) : undefined;
    } finally {
      db.close();
    }
  } catch {
    // The host owns the index. Never create, repair, or report its contents.
    return undefined;
  }
}
