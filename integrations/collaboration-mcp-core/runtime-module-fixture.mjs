import assert from 'node:assert/strict';
import { cp, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A private source tree gives each case an independent ESM cache. Never change
// the checkout or load the operator's CLI, grants, model or native sessions.
export async function release(t) {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, 'collab-module-'));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  for (const directory of ['plugins/persistent-agents', 'plugins/external-agent-routing', 'plugins/agent-collaboration',
    'plugins/desktop-collaboration-bridge', 'plugins/native-acp-control', 'integrations/antigravity-codex-mcp',
    'integrations/collab-monitor-ui', 'integrations/collab-monitor-reader',
    'integrations/acpx', 'integrations/collab-core', 'integrations/collaboration-mcp-core',
    'integrations/codex-dsh-mcp', 'integrations/dsh-acp']) {
    const source = fileURLToPath(new URL('../../' + directory, import.meta.url));
    await cp(source, join(root, directory), { recursive: true,
      filter: file => file === source || file === join(source,'no-mcp.json') ||
        (/\.m?js$/.test(file) && !file.endsWith('.test.mjs')) });
  }
  const agents = join(root,'plugins','persistent-agents');
  return { root, load: file => import(pathToFileURL(join(agents, file))),
    setLifecycle: code => writeFile(join(agents,'first-turn-lifecycle.mjs'), code) };
}
