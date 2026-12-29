import { accessTools } from './access.mjs';
import { senderInstructions } from './sender.mjs';

// A host choice at process startup. Tool inputs cannot opt into native or desktop routes.
export function standaloneTools(tools, source) {
  const direct = accessTools(source, true);
  return tools.map(tool => {
    const fields = tool.inputSchema.properties;
    if (fields.backend) return direct.find(t => t.name === tool.name);
    if (!fields.access) return tool;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: {
      ...fields, access: { type: 'string', enum: ['read','review','develop'],
        description: 'Per-turn ACP approval. Develop requires a project grant. Never combine with permissions.' },
    } } };
  });
}

export function standaloneInstructions(peer) {
  return `Delegate only to ${peer}. Use an absolute project cwd, reuse the same session for follow-ups and a new requestId per turn. Check collab_access before requesting develop. Follow the receipt with collab_wait and collab_result. Do not retry unknown work, replace busy sessions or delegate recursively. ${senderInstructions}`;
}
