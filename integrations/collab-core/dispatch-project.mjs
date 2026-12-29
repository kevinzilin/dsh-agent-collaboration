import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A display preference, separate from the immutable receipt and execution identity.
// Only a scoped, authorized catalog can turn this reference into a project path.
function location(root, source, session) {
  if (!source || typeof session !== 'string' || !session.trim()) return;
  const key = createHash('sha256').update(JSON.stringify([source, session])).digest('hex');
  return join(root, 'monitor-dispatch', key);
}

export async function dispatchReference(root, source, session) {
  const file = location(root, source, session);
  if (file) return readFile(file, 'utf8').catch(() => undefined);
}

export async function rememberDispatch(root, source, session, jobId) {
  const file = location(root, source, session);
  if (!file) return;
  await mkdir(join(root, 'monitor-dispatch'), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, jobId, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
