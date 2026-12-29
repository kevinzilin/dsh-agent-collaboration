// Check visibility before flattening an ACP frame. Inspect metadata namespaces
// and ACP content blocks, never assistant prose, raw tool input or output.
const privateMarker = /thought|reasoning|analysis|private|unknownraw|^think(ing)?$|^hidden$|^internal$/i;
function marked(value) {
  return value.private === true || value.isPrivate === true || value.hidden === true || value.internal === true ||
    [value.type, value.sessionUpdate, value.stream, value.tag, value.kind, value.role, value.actor?.role,
      value.channel, value.visibility, value.origin, value.source].some(v => typeof v === 'string' && privateMarker.test(v.trim()));
}

export function privateOrigin(event) {
  if (!event || typeof event !== 'object') return false;
  const blocks = [event], metadata = [];
  while (blocks.length) {
    const block = blocks.pop();
    if (!block || typeof block !== 'object') continue;
    if (marked(block)) return true;
    if (block._meta) metadata.push(block._meta);
    if (block.meta) metadata.push(block.meta);
    if (Array.isArray(block.content)) {
      for (const item of block.content) blocks.push(item);
    } else if (block.content) blocks.push(block.content);
  }
  while (metadata.length) {
    const item = metadata.pop();
    if (!item || typeof item !== 'object') continue;
    if (marked(item)) return true;
    for (const child of Object.values(item)) if (child && typeof child === 'object') metadata.push(child);
  }
  return false;
}

export function isPrivateUpdate(frame) {
  return privateOrigin(frame) || privateOrigin(frame?.params) || privateOrigin(frame?.params?.update);
}
