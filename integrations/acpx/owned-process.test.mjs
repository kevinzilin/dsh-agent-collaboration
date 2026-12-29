import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { spawnOwned } from './owned-process.mjs';

const cwd = process.cwd();
const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000); console.log('ready')";

function stopFixture(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function start(t, source, options) {
  const handle = await spawnOwned({ argv: [process.execPath, '-e', source], cwd, env: process.env, ...options });
  t.after(() => { if (handle.isRunning()) stopFixture(handle.pid); });
  return handle;
}

function assertGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('stdin EOF exits gracefully and stderr diagnostics expose only presence', async t => {
  const diagnostics = [];
  const handle = await start(t, `
    process.stderr.write('private');
    process.stdin.resume();
    process.stdin.on('end', () => process.exitCode = 7);
  `, { onDiagnostic: event => diagnostics.push(event) });
  assert.equal(handle.isRunning(), true);
  assert.equal(handle.pid, handle.child.pid);
  assert.deepEqual(await handle.retire(), {
    rootExited: true, descendantsExited: true, exitCode: 7, signal: null, forced: false,
  });
  assert.deepEqual(await handle.exited, { exitCode: 7, signal: null });
  assert.equal(handle.isRunning(), false);
  assert.deepEqual(diagnostics, [{ stderrSeen: true }]);
});

test('concurrent and later retire calls share the same forced exit', async t => {
  const handle = await start(t, stubborn, { graceMs: 100 });
  await once(handle.child.stdout, 'data');
  const first = handle.retire();
  assert.equal(handle.retire(), first);
  assert.deepEqual(await first, {
    rootExited: true, descendantsExited: true, forced: true, ...await handle.exited,
  });
  assert.equal(handle.retire(), first);
  assertGone(handle.pid);
});

for (const onEOF of [false, true]) {
  test(onEOF ? 'root creates a grandchild during shutdown' : 'grandchild survives root before retire', async t => {
    const handle = await start(t, `
      function launch() {
        const child = require('node:child_process').spawn(process.execPath,
          ['-e', 'setInterval(() => {}, 60000)'],
          { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' });
        console.log(child.pid);
        child.unref();
      }
      if (${onEOF}) process.stdin.resume().once('end', launch);
      else launch();
    `);
    const output = once(handle.child.stdout, 'data').then(([data]) => {
      const pid = Number(data.toString().trim());
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      t.after(() => stopFixture(pid));
      return pid;
    });
    const [pid, result] = await Promise.all([output, onEOF && handle.retire()]);
    assert.deepEqual(await handle.exited, { exitCode: 0, signal: null });
    if (!onEOF) assert.equal(process.kill(pid, 0), true);
    assert.deepEqual(result || await handle.retire(), {
      rootExited: true, descendantsExited: true, exitCode: 0, signal: null, forced: true,
    });
    assertGone(pid);
  });
}

test('reused descendant PID is neither killed nor counted as alive', async t => {
  const handle = await start(t, 'process.stdin.resume()', { platform: 'win32' });
  let scans = 0;
  t.mock.method(childProcess, 'execFile', (file, args, options, done) => {
    assert.notEqual(file, 'taskkill');
    done(null, `${process.pid} ${handle.pid} 63800000000000000${scans++ ? 2 : 1}`);
  });
  assert.equal((await handle.retire()).forced, false);
});

test('later cleanup errors cannot replace the first snapshot failure', async t => {
  const handle = await start(t, 'process.stdin.resume()', { platform: 'win32' });
  let scans = 0;
  t.mock.method(childProcess, 'execFile', (file, args, options, done) => done(new Error(`scan ${++scans}`)));
  await assert.rejects(handle.retire(), e => e.code === 'CLEANUP_FAILED' && e.cause.message === 'scan 1');
  assert.equal(scans, 2);
});

test('a successful kill command without actual exit permanently rejects retirement', async t => {
  const handle = await start(t, stubborn, { graceMs: 0 });
  await once(handle.child.stdout, 'data');
  let attempted;
  if (process.platform === 'win32') {
    t.mock.method(childProcess, 'execFile', (file, args, options, done) => {
      if (file === 'taskkill') attempted = true;
      done(null, '');
    });
  } else {
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid !== -handle.pid || signal !== 'SIGKILL') return kill(pid, signal);
      attempted = true;
      return true;
    });
  }
  const first = handle.retire();
  assert.equal(handle.retire(), first);
  await assert.rejects(first, { code: 'CLEANUP_FAILED' });
  assert.equal(attempted, true);
  assert.equal(handle.isRunning(), true);
  stopFixture(handle.pid);
  await handle.exited;
  assert.equal(handle.retire(), first);
  await assert.rejects(handle.retire(), { code: 'CLEANUP_FAILED' });
});

test('invalid argv and missing executable reject at startup', async () => {
  for (const argv of [[], 'node', ['missing-owned-process-' + process.pid]]) {
    await assert.rejects(spawnOwned({ argv, cwd }), { code: 'AGENT_STARTUP_FAILED' });
  }
});
