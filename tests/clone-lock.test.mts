import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  acquireCloneLock,
  acquireCloneLockAtPath,
  CLONE_LOCK_WINDOWS_DENIED_RETRIES,
  CloneLockTimeoutError,
  checkCloneLock,
  releaseCloneLock,
  resolveCloneLockPath,
  withCloneLock,
} from '../src/scripts/clone-lock.mts';
import { fixtureEnv } from './test-utils.mts';

// Reaches the CJS side of `node:child_process` for the `execFileSync` patch
// (propagated to the source module's ESM import by
// `syncBuiltinESMExports`) in the #3664 retry tests at the end of this file.
const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'scripts/clone-lock.mjs');

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, env: fixtureEnv(), stdio: 'pipe' });
}

function setupRepo(): string {
  const primary = mkdtempSync(join(tmpdir(), 'idd-clone-lock-'));
  git(primary, ['init', '-b', 'main']);
  git(primary, ['config', 'user.email', 'test@example.com']);
  git(primary, ['config', 'user.name', 'Test']);
  writeFileSync(join(primary, 'seed.txt'), 'seed\n');
  git(primary, ['add', 'seed.txt']);
  git(primary, ['commit', '-m', 'seed']);
  return primary;
}

function teardown(primary: string): void {
  rmSync(primary, { recursive: true, force: true });
}

function startCliExec(
  primary: string,
  commandScript: string,
  timeoutMs?: number,
): ReturnType<typeof spawn> {
  return startCliCommand(
    primary,
    process.execPath,
    ['-e', commandScript],
    timeoutMs,
  );
}

function startCliCommand(
  primary: string,
  command: string,
  commandArgs: string[],
  timeoutMs?: number,
): ReturnType<typeof spawn> {
  const args = [
    CLI_PATH,
    '--exec',
    '--agent-id',
    'agent-signal-test',
    '--repo',
    primary,
  ];
  if (timeoutMs !== undefined) args.push('--timeout-ms', String(timeoutMs));
  args.push('--', command, ...commandArgs);
  return spawn(process.execPath, args, {
    env: fixtureEnv(),
    stdio: 'ignore',
  });
}

async function waitForCondition(
  condition: () => boolean,
  description: string,
  wrapper?: ReturnType<typeof spawn>,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (
      wrapper !== undefined &&
      (wrapper.exitCode !== null || wrapper.signalCode !== null)
    ) {
      throw new Error(`${description}; wrapper exited before it was ready`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function waitForProcessExit(
  child: ReturnType<typeof spawn>,
  timeoutMs = 10_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      cleanup();
      resolve({ code, signal });
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `timed out waiting for child process ${child.pid ?? '<unknown>'} to exit`,
        ),
      );
    }, timeoutMs);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  if (process.platform !== 'linux') return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commandEnd = stat.lastIndexOf(')');
    return (
      commandEnd < 0 ||
      !['Z', 'X'].includes(
        stat
          .slice(commandEnd + 2)
          .trim()
          .split(/\s+/)[0] ?? '',
      )
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function linuxProcessState(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commandEnd = stat.lastIndexOf(')');
    return commandEnd < 0
      ? null
      : (stat
          .slice(commandEnd + 2)
          .trim()
          .split(/\s+/)[0] ?? null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function hasRunningLinuxTask(pid: number): boolean {
  let taskEntries: string[];
  try {
    taskEntries = readdirSync(`/proc/${pid}/task`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return taskEntries.some((taskId) => {
    try {
      const stat = readFileSync(`/proc/${pid}/task/${taskId}/stat`, 'utf8');
      const commandEnd = stat.lastIndexOf(')');
      const state =
        commandEnd < 0
          ? null
          : (stat
              .slice(commandEnd + 2)
              .trim()
              .split(/\s+/)[0] ?? null);
      return state !== null && state !== 'Z' && state !== 'X';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
}

async function stopPid(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  await waitForCondition(
    () => !isPidAlive(pid),
    `child process ${pid} to stop`,
  );
}

function readyScript(readyPath: string, body: string): string {
  return (
    `const fs=require('node:fs');const ready=${JSON.stringify(readyPath)};` +
    `const temp=ready+'.tmp';` +
    `${body};fs.writeFileSync(temp,String(process.pid));fs.renameSync(temp,ready);`
  );
}

async function assertSignalForwarded(
  signal: NodeJS.Signals,
  expectedStatus: number,
): Promise<void> {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let childPid: number | null = null;
  try {
    const readyPath = join(primary, 'child-ready.txt');
    wrapper = startCliExec(
      primary,
      readyScript(readyPath, 'setInterval(()=>{},1000)'),
    );
    wrapperExit = waitForProcessExit(wrapper);
    await waitForCondition(
      () => existsSync(readyPath),
      'wrapped child readiness file',
      wrapper,
    );
    childPid = Number(readFileSync(readyPath, 'utf8'));
    assert.ok(childPid > 0);
    assert.equal(checkCloneLock(primary).present, true);

    assert.equal(wrapper.kill(signal), true);
    const exit = await wrapperExit;
    assert.equal(exit.code, expectedStatus);
    assert.equal(exit.signal, null);
    assert.equal(checkCloneLock(primary).present, false);
    assert.equal(isPidAlive(childPid), false);
  } finally {
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    if (childPid !== null && isPidAlive(childPid)) {
      await stopPid(childPid);
    }
    teardown(primary);
  }
}

test('resolveCloneLockPath resolves to the shared git-common-dir, identically from the primary and a linked worktree', () => {
  const primary = setupRepo();
  try {
    const worktree = join(primary, '..', 'linked-wt');
    git(primary, ['worktree', 'add', worktree, '-b', 'issue/1-test', 'main']);
    try {
      const fromPrimary = resolveCloneLockPath(primary);
      const fromWorktree = resolveCloneLockPath(worktree);
      assert.equal(fromPrimary, fromWorktree);
      assert.ok(fromPrimary.endsWith('idd-clone.lock'));
    } finally {
      git(primary, ['worktree', 'remove', '--force', worktree]);
    }
  } finally {
    teardown(primary);
  }
});

test('check: reports absence without creating a lock', () => {
  const primary = setupRepo();
  try {
    const check = checkCloneLock(primary);
    assert.equal(check.present, false);
    assert.equal(existsSync(resolveCloneLockPath(primary)), false);
  } finally {
    teardown(primary);
  }
});

test('acquire/release: a fresh acquire succeeds and release removes the lock', () => {
  const primary = setupRepo();
  try {
    const handle = acquireCloneLock(primary, 'agent-a', 5_000);
    const check = checkCloneLock(primary);
    assert.equal(check.present, true);
    assert.equal(check.holder?.pid, process.pid);
    assert.equal(check.holderAlive, true);
    releaseCloneLock(handle);
    assert.equal(checkCloneLock(primary).present, false);
  } finally {
    teardown(primary);
  }
});

test('release: a stale token mismatch is a no-op, never disturbs the current holder', () => {
  const primary = setupRepo();
  try {
    const handle = acquireCloneLock(primary, 'agent-a', 5_000);
    releaseCloneLock({ path: handle.path, token: 'not-the-real-token' });
    assert.equal(checkCloneLock(primary).present, true);
    releaseCloneLock(handle);
  } finally {
    teardown(primary);
  }
});

test('acquire: a held lock blocks a separate-process acquirer until the first releases', async () => {
  // acquireCloneLock() is intentionally fully synchronous (it blocks via
  // Atomics.wait, matching the rest of this module's sync style), so it
  // cannot be raced against a same-process setTimeout -- the busy-wait
  // would starve the event loop the timer needs to fire. Cross-process
  // concurrency is this lock's real use case anyway (see the CLI
  // concurrent-invocations test below), so the "second acquirer" here is a
  // genuine child process via the CLI, not an in-process call.
  const primary = setupRepo();
  try {
    const first = acquireCloneLock(primary, 'agent-a', 5_000);

    const waiter = execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--exec',
        '--agent-id',
        'agent-b',
        '--repo',
        primary,
        '--timeout-ms',
        '5000',
        '--',
        process.execPath,
        '-e',
        'process.stdout.write(String(Date.now()))',
      ],
      { env: fixtureEnv() },
    );

    await new Promise((resolve) => setTimeout(resolve, 300));
    const releasedAt = Date.now();
    releaseCloneLock(first);

    const { stdout } = await waiter;
    const acquiredAt = Number(stdout);
    assert.ok(
      acquiredAt >= releasedAt - 50,
      `expected the waiter to acquire only after release (acquiredAt=${acquiredAt}, releasedAt=${releasedAt})`,
    );
  } finally {
    teardown(primary);
  }
});

test('acquire: times out with CloneLockTimeoutError, naming the lock path and the recorded holder, when the lock is never released', () => {
  const primary = setupRepo();
  try {
    const first = acquireCloneLock(primary, 'agent-a', 60_000);
    try {
      assert.throws(
        () => acquireCloneLock(primary, 'agent-b', 300),
        (error: unknown) => {
          assert.ok(error instanceof CloneLockTimeoutError);
          assert.match(error.message, /timed out waiting for clone lock:/);
          assert.match(error.message, new RegExp(`held by pid ${process.pid}`));
          assert.match(error.message, /agent "agent-a"/);
          assert.match(error.message, /still appears to be running/);
          assert.match(error.message, /remove the lock manually: rm /);
          return true;
        },
      );
    } finally {
      releaseCloneLock(first);
    }
  } finally {
    teardown(primary);
  }
});

test('acquire: NEVER automatically takes over a lock, even one recording a confirmed-dead pid or a malformed body -- this module deliberately has no automatic stale-lock recovery (see the module header comment: three prior auto-recovery designs each had a genuine concurrency defect found in review)', async () => {
  const primary = setupRepo();
  try {
    const path = resolveCloneLockPath(primary);

    // A lock recording a pid that is, by construction, not running.
    const deadPid = spawnDeadPid();
    writeFileSync(
      path,
      JSON.stringify({
        pid: deadPid,
        token: 'dead-holder',
        agentId: 'agent-dead',
        acquiredAt: new Date().toISOString(),
      }),
    );
    await assert.rejects(
      (async () => acquireCloneLock(primary, 'agent-b', 300))(),
      CloneLockTimeoutError,
    );
    assert.equal(checkCloneLock(primary).holder?.token, 'dead-holder');

    // A malformed body is likewise left untouched.
    writeFileSync(path, '{"unexpected": "shape"}');
    await assert.rejects(
      (async () => acquireCloneLock(primary, 'agent-b', 300))(),
      CloneLockTimeoutError,
    );
    const check = checkCloneLock(primary);
    assert.equal(check.present, true);
    assert.equal(check.malformed, true);
  } finally {
    teardown(primary);
  }
});

/**
 * A genuinely dead PID: `spawnSync` blocks until the child has already
 * exited, so its `pid` is guaranteed not to be running by the time it is
 * read back (short of the OS recycling that exact pid in the meantime,
 * which is not realistic within a test's lifetime).
 */
function spawnDeadPid(): number {
  const pid = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
    env: fixtureEnv(),
  }).pid;
  assert.ok(typeof pid === 'number' && pid > 0);
  return pid;
}

test('check: a lock body with an unsafe pid (0, negative, or non-integer -- POSIX gives kill() special meaning for those) is treated as malformed, never passed to process.kill()', () => {
  const primary = setupRepo();
  try {
    const path = resolveCloneLockPath(primary);
    for (const badPid of [0, -1, 1.5, Number.NaN]) {
      writeFileSync(
        path,
        JSON.stringify({
          pid: badPid,
          token: 'bad-pid-holder',
          agentId: 'agent-bad',
          acquiredAt: new Date().toISOString(),
        }),
      );
      const check = checkCloneLock(primary);
      assert.equal(check.present, true);
      assert.equal(
        check.malformed,
        true,
        `expected pid ${badPid} to be treated as malformed`,
      );
      assert.equal(check.holder, undefined);
    }
  } finally {
    teardown(primary);
  }
});

test('check: holderAlive reports false for a lock recording a confirmed-dead pid', () => {
  const primary = setupRepo();
  try {
    const path = resolveCloneLockPath(primary);
    writeFileSync(
      path,
      JSON.stringify({
        pid: spawnDeadPid(),
        token: 'dead-holder',
        agentId: 'agent-dead',
        acquiredAt: new Date().toISOString(),
      }),
    );
    const check = checkCloneLock(primary);
    assert.equal(check.present, true);
    assert.equal(check.holderAlive, false);
  } finally {
    teardown(primary);
  }
});

test('withCloneLock: releases even when the wrapped command fails', async () => {
  const primary = setupRepo();
  try {
    const status = await withCloneLock(primary, 'agent-a', process.execPath, [
      '-e',
      'process.exit(7)',
    ]);
    assert.equal(status, 7);
    assert.equal(checkCloneLock(primary).present, false);
  } finally {
    teardown(primary);
  }
});

test('withCloneLock: runs the wrapped command with cwd set to repoPath', async () => {
  const primary = setupRepo();
  try {
    const outPath = join(primary, 'cwd-observed.txt');
    const status = await withCloneLock(primary, 'agent-a', process.execPath, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(outPath)}, process.cwd())`,
    ]);
    assert.equal(status, 0);
    assert.equal(
      realpathSync(readFileSync(outPath, 'utf8')),
      realpathSync(primary),
    );
  } finally {
    teardown(primary);
  }
});

test('CLI: --check reports a malformed lock body as present+malformed, without throwing', () => {
  const primary = setupRepo();
  try {
    writeFileSync(resolveCloneLockPath(primary), '{"unexpected": "shape"}');
    const stdout = execFileSync(
      process.execPath,
      [CLI_PATH, '--check', '--repo', primary],
      { encoding: 'utf8', env: fixtureEnv() },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.present, true);
    assert.equal(parsed.malformed, true);
  } finally {
    teardown(primary);
  }
});

test('CLI: --exec exits 3 with a diagnostic message on timeout', async () => {
  const primary = setupRepo();
  try {
    const holder = acquireCloneLock(primary, 'agent-a', 60_000);
    try {
      await assert.rejects(
        execFileAsync(
          process.execPath,
          [
            CLI_PATH,
            '--exec',
            '--agent-id',
            'agent-b',
            '--repo',
            primary,
            '--timeout-ms',
            '200',
            '--',
            process.execPath,
            '-e',
            'process.exit(0)',
          ],
          { env: fixtureEnv() },
        ),
        (error: NodeJS.ErrnoException & { stderr?: string }) => {
          assert.equal(error.code, 3);
          assert.match(error.stderr ?? '', /timed out waiting for clone lock:/);
          assert.match(error.stderr ?? '', /remove the lock manually: rm /);
          return true;
        },
      );
    } finally {
      releaseCloneLock(holder);
    }
  } finally {
    teardown(primary);
  }
});

test('CLI: --exec propagates the wrapped command exit code and requires a `--` command', async () => {
  const primary = setupRepo();
  try {
    const ok = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--exec',
        '--agent-id',
        'agent-a',
        '--repo',
        primary,
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      { env: fixtureEnv() },
    );
    assert.equal(ok.stdout, '');

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          CLI_PATH,
          '--exec',
          '--agent-id',
          'agent-a',
          '--repo',
          primary,
          '--',
          process.execPath,
          '-e',
          'process.exit(9)',
        ],
        { env: fixtureEnv() },
      ),
      (error: NodeJS.ErrnoException) => {
        assert.equal(error.code, 9);
        return true;
      },
    );

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [CLI_PATH, '--exec', '--agent-id', 'agent-a', '--repo', primary],
        { env: fixtureEnv() },
      ),
      (error: NodeJS.ErrnoException & { stderr?: string }) => {
        assert.match(error.stderr ?? '', /requires a command after `--`/);
        return true;
      },
    );
  } finally {
    teardown(primary);
  }
});

test(
  'CLI: --exec forwards SIGTERM, waits for the child, then releases the lock',
  { skip: process.platform === 'win32' },
  async () => assertSignalForwarded('SIGTERM', 143),
);

test(
  'CLI: --exec forwards SIGINT, waits for the child, then releases the lock',
  { skip: process.platform === 'win32' },
  async () => assertSignalForwarded('SIGINT', 130),
);

test(
  'CLI: --exec forwards SIGHUP, waits for the child, then releases the lock',
  { skip: process.platform === 'win32' },
  async () => assertSignalForwarded('SIGHUP', 129),
);

test('CLI: --exec signals shell descendants before releasing the lock', {
  skip: process.platform === 'win32',
}, async () => {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let descendantPid: number | null = null;
  try {
    const descendantPath = join(primary, 'descendant-pid.txt');
    wrapper = startCliCommand(primary, 'sh', [
      '-c',
      'sleep 60 & child=$!; temp="$1.tmp"; ' +
        'printf "%s" "$child" > "$temp"; mv "$temp" "$1"; wait',
      'sh',
      descendantPath,
    ]);
    wrapperExit = waitForProcessExit(wrapper);
    await waitForCondition(
      () => existsSync(descendantPath),
      'shell descendant readiness file',
      wrapper,
    );
    descendantPid = Number(readFileSync(descendantPath, 'utf8'));
    assert.ok(descendantPid > 0);
    assert.equal(checkCloneLock(primary).present, true);

    assert.equal(wrapper.kill('SIGTERM'), true);
    const exit = await wrapperExit;
    assert.equal(exit.code, 143);
    assert.equal(exit.signal, null);
    assert.equal(isPidAlive(descendantPid), false);
    assert.equal(checkCloneLock(primary).present, false);
  } finally {
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    if (descendantPid !== null && isPidAlive(descendantPid)) {
      await stopPid(descendantPid);
    }
    teardown(primary);
  }
});

test('CLI: --exec keeps the lock until a signaled descendant exits', {
  skip: process.platform === 'win32',
}, async () => {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let parentPid: number | null = null;
  let descendantPid: number | null = null;
  try {
    const parentPath = join(primary, 'parent-pid.txt');
    const descendantPath = join(primary, 'descendant-pid.txt');
    const signalPath = join(primary, 'descendant-signal.txt');
    const descendantScript = readyScript(
      descendantPath,
      `process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(signalPath)},'SIGTERM');` +
        'setTimeout(()=>process.exit(0),3000)});' +
        'setInterval(()=>{},1000)',
    );
    const parentScript = readyScript(
      parentPath,
      `const {spawn}=require('node:child_process');` +
        `spawn(process.execPath,['-e',${JSON.stringify(descendantScript)}],{stdio:'ignore'});` +
        'setInterval(()=>{},1000)',
    );
    wrapper = startCliExec(primary, parentScript);
    wrapperExit = waitForProcessExit(wrapper);
    await waitForCondition(
      () => existsSync(parentPath) && existsSync(descendantPath),
      'command and descendant readiness files',
      wrapper,
    );
    parentPid = Number(readFileSync(parentPath, 'utf8'));
    descendantPid = Number(readFileSync(descendantPath, 'utf8'));
    assert.ok(parentPid > 0);
    assert.ok(descendantPid > 0);
    assert.equal(checkCloneLock(primary).present, true);

    assert.equal(wrapper.kill('SIGTERM'), true);
    await waitForCondition(
      () => existsSync(signalPath),
      'descendant to record SIGTERM',
      wrapper,
    );
    await waitForCondition(
      () => parentPid !== null && !isPidAlive(parentPid),
      'direct child to stop while its descendant is still running',
      wrapper,
    );
    assert.equal(descendantPid !== null && isPidAlive(descendantPid), true);
    assert.equal(checkCloneLock(primary).present, true);

    const exit = await wrapperExit;
    assert.equal(exit.code, 143);
    assert.equal(exit.signal, null);
    assert.equal(isPidAlive(descendantPid), false);
    assert.equal(checkCloneLock(primary).present, false);
  } finally {
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    if (parentPid !== null && isPidAlive(parentPid)) {
      await stopPid(parentPid);
    }
    if (descendantPid !== null && isPidAlive(descendantPid)) {
      await stopPid(descendantPid);
    }
    teardown(primary);
  }
});

test('CLI: --exec keeps the lock while a zombie leader has a running thread', {
  skip: process.platform !== 'linux',
}, async (context) => {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let childPid: number | null = null;
  try {
    const compiler = spawnSync('cc', ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (
      (compiler.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    ) {
      context.skip('cc is required to build the Linux process fixture');
      return;
    }
    assert.equal(
      compiler.status,
      0,
      compiler.stderr || compiler.error?.message,
    );

    const sourcePath = join(primary, 'zombie-leader.c');
    const executablePath = join(primary, 'zombie-leader');
    const readyPath = join(primary, 'child-ready.txt');
    const signalPath = join(primary, 'child-signal.txt');
    writeFileSync(
      sourcePath,
      [
        '#define _POSIX_C_SOURCE 200809L',
        '#include <fcntl.h>',
        '#include <pthread.h>',
        '#include <signal.h>',
        '#include <stdatomic.h>',
        '#include <stdio.h>',
        '#include <stdlib.h>',
        '#include <unistd.h>',
        'static int signal_fd = -1;',
        'static atomic_int worker_ready = 0;',
        'static void on_sigterm(int signal_number) {',
        '  (void)signal_number;',
        '  const char marker[] = "SIGTERM";',
        '  (void)write(signal_fd, marker, sizeof(marker) - 1);',
        '}',
        'static void *worker(void *argument) {',
        '  const char *signal_path = argument;',
        '  signal_fd = open(signal_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);',
        '  if (signal_fd < 0) { atomic_store(&worker_ready, -1); return NULL; }',
        '  struct sigaction action = {0};',
        '  action.sa_handler = on_sigterm;',
        '  sigemptyset(&action.sa_mask);',
        '  sigaction(SIGTERM, &action, NULL);',
        '  atomic_store(&worker_ready, 1);',
        '  for (;;) pause();',
        '  return NULL;',
        '}',
        'int main(int argc, char **argv) {',
        '  if (argc != 3) return 2;',
        '  pthread_t thread;',
        '  if (pthread_create(&thread, NULL, worker, argv[2]) != 0) return 3;',
        '  while (!atomic_load(&worker_ready)) {}',
        '  if (atomic_load(&worker_ready) < 0) return 6;',
        '  char ready_tmp[4096];',
        '  int temp_length = snprintf(ready_tmp, sizeof(ready_tmp), "%s.tmp", argv[1]);',
        '  if (temp_length < 0 || (size_t)temp_length >= sizeof(ready_tmp)) return 4;',
        '  int ready_fd = open(ready_tmp, O_WRONLY | O_CREAT | O_TRUNC, 0600);',
        '  if (ready_fd < 0) return 4;',
        '  char pid[32];',
        '  int length = snprintf(pid, sizeof(pid), "%ld", (long)getpid());',
        '  if (write(ready_fd, pid, (size_t)length) != length) { close(ready_fd); return 5; }',
        '  close(ready_fd);',
        '  if (rename(ready_tmp, argv[1]) != 0) return 7;',
        '  pthread_exit(NULL);',
        '}',
      ].join('\n'),
    );
    const build = spawnSync(
      'cc',
      ['-std=c11', '-pthread', sourcePath, '-o', executablePath],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(build.status, 0, build.stderr || build.error?.message);

    wrapper = startCliCommand(primary, executablePath, [readyPath, signalPath]);
    wrapperExit = waitForProcessExit(wrapper);
    await waitForCondition(
      () => existsSync(readyPath),
      'zombie-leader fixture readiness file',
      wrapper,
    );
    const reportedPid = Number(readFileSync(readyPath, 'utf8'));
    assert.ok(Number.isSafeInteger(reportedPid) && reportedPid > 0);
    childPid = reportedPid;
    await waitForCondition(
      () =>
        linuxProcessState(childPid as number) === 'Z' &&
        hasRunningLinuxTask(childPid as number),
      'zombie process leader with a live thread',
      wrapper,
    );
    assert.equal(checkCloneLock(primary).present, true);

    assert.equal(wrapper.kill('SIGTERM'), true);
    await waitForCondition(
      () =>
        existsSync(signalPath) &&
        readFileSync(signalPath, 'utf8').includes('SIGTERM'),
      'live thread to receive SIGTERM',
      wrapper,
    );
    assert.equal(checkCloneLock(primary).present, true);
    assert.equal(wrapper.exitCode, null);

    try {
      process.kill(-childPid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    const exit = await wrapperExit;
    assert.equal(exit.code, 143);
    assert.equal(exit.signal, null);
    assert.equal(checkCloneLock(primary).present, false);
  } finally {
    if (childPid !== null && Number.isSafeInteger(childPid) && childPid > 0) {
      try {
        process.kill(-childPid, 'SIGKILL');
      } catch {
        // The process group may exit between the test and cleanup checks.
      }
    }
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    teardown(primary);
  }
});

test('CLI: --exec keeps the lock until a child that traps SIGTERM exits', {
  skip: process.platform === 'win32',
}, async () => {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let childPid: number | null = null;
  try {
    const readyPath = join(primary, 'child-ready.txt');
    const signalsPath = join(primary, 'child-signals.txt');
    const childScript = readyScript(
      readyPath,
      `const signals=${JSON.stringify(signalsPath)};` +
        `process.on('SIGTERM',()=>{fs.appendFileSync(signals,'SIGTERM\\n');` +
        `setTimeout(()=>process.exit(0),1000)});` +
        `process.on('SIGINT',()=>fs.appendFileSync(signals,'SIGINT\\n'));` +
        'setInterval(()=>{},1000)',
    );
    wrapper = startCliExec(primary, childScript);
    wrapperExit = waitForProcessExit(wrapper);
    await waitForCondition(
      () => existsSync(readyPath),
      'wrapped child readiness file',
      wrapper,
    );
    childPid = Number(readFileSync(readyPath, 'utf8'));
    assert.ok(childPid > 0);

    assert.equal(wrapper.kill('SIGTERM'), true);
    await waitForCondition(
      () =>
        existsSync(signalsPath) &&
        readFileSync(signalsPath, 'utf8').includes('SIGTERM'),
      'child to record SIGTERM',
      wrapper,
    );
    assert.equal(checkCloneLock(primary).present, true);

    assert.equal(wrapper.kill('SIGINT'), true);
    await waitForCondition(
      () => readFileSync(signalsPath, 'utf8').includes('SIGTERM\nSIGINT\n'),
      'child to record SIGINT after SIGTERM',
      wrapper,
    );
    assert.equal(checkCloneLock(primary).present, true);

    const exit = await wrapperExit;
    assert.equal(exit.code, 143);
    assert.equal(exit.signal, null);
    assert.equal(checkCloneLock(primary).present, false);
    assert.equal(isPidAlive(childPid), false);
  } finally {
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    if (childPid !== null && isPidAlive(childPid)) {
      await stopPid(childPid);
    }
    teardown(primary);
  }
});

test('CLI: --exec preserves exit 7 and releases the lock when no signal arrives', async () => {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  try {
    wrapper = startCliExec(primary, 'process.exit(7)');
    wrapperExit = waitForProcessExit(wrapper);
    const exit = await wrapperExit;
    assert.equal(exit.code, 7);
    assert.equal(exit.signal, null);
    assert.equal(checkCloneLock(primary).present, false);
  } finally {
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    teardown(primary);
  }
});

test('CLI: SIGKILL leaves the lock and a second --exec times out', {
  skip: process.platform === 'win32',
}, async () => {
  const primary = setupRepo();
  let wrapper: ReturnType<typeof spawn> | null = null;
  let wrapperExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let waiter: ReturnType<typeof spawn> | null = null;
  let waiterExit: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;
  let childPid: number | null = null;
  try {
    const readyPath = join(primary, 'child-ready.txt');
    wrapper = startCliExec(
      primary,
      readyScript(readyPath, 'setInterval(()=>{},1000)'),
    );
    wrapperExit = waitForProcessExit(wrapper);
    await waitForCondition(
      () => existsSync(readyPath),
      'wrapped child readiness file',
      wrapper,
    );
    childPid = Number(readFileSync(readyPath, 'utf8'));
    assert.ok(childPid > 0);

    assert.equal(wrapper.kill('SIGKILL'), true);
    const exit = await wrapperExit;
    assert.equal(exit.signal, 'SIGKILL');
    assert.equal(checkCloneLock(primary).present, true);

    waiter = startCliExec(primary, 'process.exit(0)', 200);
    waiterExit = waitForProcessExit(waiter);
    const waiterResult = await waiterExit;
    assert.equal(waiterResult.code, 3);
    assert.equal(checkCloneLock(primary).present, true);
  } finally {
    if (
      waiter !== null &&
      waiter.exitCode === null &&
      waiter.signalCode === null
    ) {
      waiter.kill('SIGKILL');
      await waiterExit?.catch(() => undefined);
    }
    if (
      wrapper !== null &&
      wrapper.exitCode === null &&
      wrapper.signalCode === null
    ) {
      wrapper.kill('SIGKILL');
      await wrapperExit?.catch(() => undefined);
    }
    if (childPid !== null && isPidAlive(childPid)) {
      await stopPid(childPid);
    }
    teardown(primary);
  }
});

test('withCloneLock removes signal handlers when releasing its lock throws', async () => {
  const primary = setupRepo();
  const fs = require('node:fs') as typeof import('node:fs');
  const originalUnlinkSync = fs.unlinkSync;
  const releaseError = Object.assign(new Error('injected unlink failure'), {
    code: 'EACCES',
  });
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  const listenersBefore = signals.map((signal) =>
    process.listenerCount(signal),
  );
  try {
    fs.unlinkSync = (() => {
      throw releaseError;
    }) as typeof fs.unlinkSync;
    require('node:module').syncBuiltinESMExports();

    await assert.rejects(
      withCloneLock(primary, 'agent-a', process.execPath, [
        '-e',
        'process.exit(0)',
      ]),
      (error: unknown) => error === releaseError,
    );
    assert.equal(checkCloneLock(primary).present, true);
    assert.deepEqual(
      signals.map((signal) => process.listenerCount(signal)),
      listenersBefore,
    );
  } finally {
    fs.unlinkSync = originalUnlinkSync;
    require('node:module').syncBuiltinESMExports();
    rmSync(resolveCloneLockPath(primary), { force: true });
    teardown(primary);
  }
});

test('CLI: concurrent --exec invocations serialize the wrapped command — no two critical sections overlap', async () => {
  const primary = setupRepo();
  const logPath = join(primary, 'activity.log');
  writeFileSync(logPath, '');
  try {
    const CONCURRENT_WORKERS = 4;
    const criticalSectionScript =
      'const fs=require("fs");const log=process.env.IDD_TEST_LOG;const idx=process.env.IDD_TEST_IDX;' +
      'fs.appendFileSync(log,"start "+idx+" "+Date.now()+"\\n");' +
      'const until=Date.now()+120;while(Date.now()<until){}' +
      'fs.appendFileSync(log,"end "+idx+" "+Date.now()+"\\n");';

    await Promise.all(
      Array.from({ length: CONCURRENT_WORKERS }, (_unused, index) =>
        execFileAsync(
          process.execPath,
          [
            CLI_PATH,
            '--exec',
            '--agent-id',
            `agent-${index}`,
            '--repo',
            primary,
            '--timeout-ms',
            '20000',
            '--',
            process.execPath,
            '-e',
            criticalSectionScript,
          ],
          {
            env: {
              ...fixtureEnv(),
              IDD_TEST_LOG: logPath,
              IDD_TEST_IDX: String(index),
            },
          },
        ),
      ),
    );

    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    const intervals = new Map<string, { start: number; end: number }>();
    for (const line of lines) {
      const [kind, idx, ts] = line.split(' ');
      const entry = intervals.get(idx) ?? { start: 0, end: 0 };
      if (kind === 'start') {
        entry.start = Number(ts);
      } else {
        entry.end = Number(ts);
      }
      intervals.set(idx, entry);
    }
    assert.equal(intervals.size, CONCURRENT_WORKERS);

    const sorted = Array.from(intervals.values()).sort(
      (first, second) => first.start - second.start,
    );
    for (let index = 1; index < sorted.length; index += 1) {
      assert.ok(
        sorted[index].start >= sorted[index - 1].end,
        `expected non-overlapping critical sections, got: ${JSON.stringify(sorted)}`,
      );
    }
  } finally {
    teardown(primary);
  }
});

// ---------------------------------------------------------------------------
// #3664: resolveCloneLockPath retries a spurious `git rev-parse` exit
// (status 1, whitespace-only stderr) exactly once. Patches
// `child_process.execFileSync` on the main thread (same technique as
// tests/claim-lock.test.mts) and delegates every spawn the test does not
// fail on purpose to the real git.
// ---------------------------------------------------------------------------

type RevParseStubAction =
  | { throws: unknown }
  | { returns: string }
  // Run a different command with the caller's own spawn options, so the
  // resulting failure is a real node-shaped `execFileSync` error.
  | { substitute: { file: string; args: string[] } }
  | undefined;

function withRevParseStub(
  decide: (spawnIndex: number) => RevParseStubAction,
  body: () => void,
): string[][] {
  const cp = require('node:child_process');
  const originalExecFileSync = cp.execFileSync;
  const spawns: string[][] = [];
  try {
    cp.execFileSync = (...args: Parameters<typeof originalExecFileSync>) => {
      const [file, cmdArgs] = args;
      if (
        file === 'git' &&
        Array.isArray(cmdArgs) &&
        cmdArgs[2] === 'rev-parse'
      ) {
        const index = spawns.length;
        spawns.push([...cmdArgs]);
        const action = decide(index);
        if (action !== undefined) {
          if ('throws' in action) {
            throw action.throws;
          }
          if ('substitute' in action) {
            return originalExecFileSync(
              action.substitute.file,
              action.substitute.args,
              args[2],
            );
          }
          return action.returns;
        }
      }
      return originalExecFileSync(...args);
    };
    require('node:module').syncBuiltinESMExports();
    body();
  } finally {
    cp.execFileSync = originalExecFileSync;
    require('node:module').syncBuiltinESMExports();
  }
  return spawns;
}

function stubbedGitExit(
  message: string,
  fields: { status?: number | null; stdout?: string; stderr?: unknown },
): Error {
  return Object.assign(new Error(message), { signal: null, ...fields });
}

const SPURIOUS_CLONE_LOCK_EXITS: ReadonlyArray<{
  name: string;
  stdout: (realPath: string) => string;
  stderr: string;
}> = [
  { name: 'empty stdout', stdout: () => '', stderr: '' },
  {
    name: 'a decoy stdout',
    stdout: () => `${join(tmpdir(), 'idd-3664-absent-decoy', '.git')}\n`,
    stderr: '',
  },
  { name: 'correct stdout', stdout: (realPath) => `${realPath}\n`, stderr: '' },
  { name: 'whitespace-only stderr', stdout: () => '', stderr: '\n' },
];

for (const shape of SPURIOUS_CLONE_LOCK_EXITS) {
  test(`resolveCloneLockPath: a spurious exit (status 1, ${shape.name}) is retried once and the retry's output is used (#3664)`, () => {
    const primary = setupRepo();
    try {
      const expected = resolveCloneLockPath(primary);
      const realGitDir = dirname(expected);
      let resolved: string | undefined;
      const spawns = withRevParseStub(
        (index) =>
          index === 0
            ? {
                throws: stubbedGitExit('stubbed spurious exit', {
                  status: 1,
                  stdout: shape.stdout(realGitDir),
                  stderr: shape.stderr,
                }),
              }
            : undefined,
        () => {
          resolved = resolveCloneLockPath(primary);
        },
      );
      assert.equal(resolved, expected);
      assert.equal(spawns.length, 2);
    } finally {
      teardown(primary);
    }
  });
}

test('resolveCloneLockPath: two consecutive spurious exits throw the second error unchanged after exactly two spawns (#3664)', () => {
  const primary = setupRepo();
  try {
    const errors = [
      stubbedGitExit('first spurious exit', {
        status: 1,
        stdout: '',
        stderr: '',
      }),
      stubbedGitExit('second spurious exit', {
        status: 1,
        stdout: '',
        stderr: ' \n',
      }),
    ];
    let thrown: unknown;
    const spawns = withRevParseStub(
      (index) => ({ throws: errors[index] }),
      () => {
        try {
          resolveCloneLockPath(primary);
        } catch (error) {
          thrown = error;
        }
      },
    );
    assert.strictEqual(thrown, errors[1]);
    assert.equal(spawns.length, 2);
  } finally {
    teardown(primary);
  }
});

const NON_RETRYABLE_CLONE_LOCK_EXITS: ReadonlyArray<{
  name: string;
  fields: { status?: number | null; stdout?: string; stderr?: unknown };
}> = [
  {
    name: 'non-whitespace stderr',
    fields: { status: 1, stdout: '', stderr: 'fatal: boom\n' },
  },
  { name: 'status 128 with empty stderr', fields: { status: 128, stderr: '' } },
  { name: 'a null status', fields: { status: null, stderr: '' } },
  { name: 'a missing status', fields: { stderr: '' } },
  { name: 'status 1 with a missing stderr', fields: { status: 1 } },
  {
    name: 'status 1 with a non-string stderr',
    fields: { status: 1, stderr: Buffer.from('') },
  },
];

for (const { name, fields } of NON_RETRYABLE_CLONE_LOCK_EXITS) {
  test(`resolveCloneLockPath: a failure with ${name} is not retried and throws its own error after one spawn (#3664)`, () => {
    const primary = setupRepo();
    try {
      const failure = stubbedGitExit('stubbed non-retryable exit', fields);
      let thrown: unknown;
      const spawns = withRevParseStub(
        () => ({ throws: failure }),
        () => {
          try {
            resolveCloneLockPath(primary);
          } catch (error) {
            thrown = error;
          }
        },
      );
      assert.strictEqual(thrown, failure);
      assert.equal(spawns.length, 1);
    } finally {
      teardown(primary);
    }
  });
}

test('resolveCloneLockPath: a nonexistent repo path still fails after exactly one real git spawn (#3664)', () => {
  const missing = join(tmpdir(), `idd-3664-missing-clone-${process.pid}`);
  let thrown: unknown;
  const spawns = withRevParseStub(
    () => undefined,
    () => {
      try {
        resolveCloneLockPath(missing);
      } catch (error) {
        thrown = error;
      }
    },
  );
  assert.ok(thrown instanceof Error, 'expected resolveCloneLockPath to throw');
  assert.equal(spawns.length, 1);
});

test('resolveCloneLockPath: a real node exit-1 error built from its own spawn options is retried (#3664)', () => {
  // Every other retry test feeds a hand-built error object; this one makes
  // the lookup's real `execFileSync` options produce the error, so a future
  // edit that drops `encoding: 'utf8'` (turning `stderr` into a Buffer and
  // silently disabling the retry) cannot keep the suite green.
  const primary = setupRepo();
  try {
    const expected = resolveCloneLockPath(primary);
    let resolved: string | undefined;
    const spawns = withRevParseStub(
      (index) =>
        index === 0
          ? {
              substitute: {
                file: process.execPath,
                args: ['-e', 'process.exit(1)'],
              },
            }
          : undefined,
      () => {
        resolved = resolveCloneLockPath(primary);
      },
    );
    assert.equal(resolved, expected);
    assert.equal(spawns.length, 2);
  } finally {
    teardown(primary);
  }
});

// --- #3679: a Windows EPERM/EACCES from the exclusive create ----------------

/**
 * Run `body` with `process.platform` forced to `platform` and the
 * exclusive create of an `idd-clone.lock` file made to fail on demand, the
 * same `syncBuiltinESMExports` technique the #3664 retry tests use. Only a
 * `writeFileSync(<...>idd-clone.lock, ..., { flag: 'wx' })` call is
 * intercepted; every other write passes through unchanged. `codeFor` gets
 * the zero-based index of the intercepted attempt and returns the error
 * code to inject, or `null` to let that attempt run for real. Returns how
 * many creates were attempted.
 *
 * Time is controlled too, so no assertion depends on how long the host
 * takes to run the loop: `Date.now` is a fake clock that starts at 0, and
 * the loop's `Atomics.wait` back-off is replaced by a stub that advances
 * that clock by the requested wait without sleeping. A stalled CI
 * worker can therefore never expire a deadline early, and the bound-sized
 * run no longer spends about three seconds of real time.
 */
function withLockCreateInjection(
  platform: NodeJS.Platform,
  codeFor: (attempt: number) => string | null,
  body: () => void,
): number {
  const fsModule = require('node:fs') as typeof import('node:fs');
  const originalWrite = fsModule.writeFileSync;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalNow = Date.now;
  const originalWait = Atomics.wait;
  let fakeNow = 0;
  let attempts = 0;
  fsModule.writeFileSync = ((...args: Parameters<typeof originalWrite>) => {
    const [file, , options] = args;
    const isLockCreate =
      typeof file === 'string' &&
      file.endsWith('idd-clone.lock') &&
      typeof options === 'object' &&
      options !== null &&
      (options as { flag?: string }).flag === 'wx';
    if (isLockCreate) {
      const attempt = attempts;
      attempts += 1;
      const code = codeFor(attempt);
      if (code !== null) {
        throw Object.assign(
          new Error(`${code}: injected on attempt ${attempt}, open '${file}'`),
          { code },
        );
      }
    }
    return originalWrite(...args);
  }) as typeof originalWrite;
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  Date.now = () => fakeNow;
  Atomics.wait = ((
    _typedArray: unknown,
    _index: unknown,
    _value: unknown,
    timeout?: number,
  ) => {
    fakeNow += timeout ?? 0;
    return 'timed-out';
  }) as typeof Atomics.wait;
  require('node:module').syncBuiltinESMExports();
  try {
    body();
  } finally {
    Date.now = originalNow;
    Atomics.wait = originalWait;
    fsModule.writeFileSync = originalWrite;
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
    require('node:module').syncBuiltinESMExports();
  }
  return attempts;
}

function withLockDir(run: (lockPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'idd-clone-lock-3679-'));
  try {
    run(join(dir, 'idd-clone.lock'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const code of ['EPERM', 'EACCES']) {
  test(`acquire (win32): ${code} on the first attempts is retried and the lock is then acquired with the caller's own body (#3679)`, () => {
    withLockDir((lockPath) => {
      let handle: { path: string; token: string } | undefined;
      const attempts = withLockCreateInjection(
        'win32',
        (attempt) => (attempt < 3 ? code : null),
        () => {
          handle = acquireCloneLockAtPath(lockPath, 'agent-win', 60_000);
        },
      );
      assert.equal(attempts, 4);
      assert.ok(handle);
      assert.equal(handle.path, lockPath);
      const body = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        agentId: string;
        token: string;
        pid: number;
      };
      assert.equal(body.agentId, 'agent-win');
      assert.equal(body.token, handle.token);
      assert.equal(body.pid, process.pid);
      releaseCloneLock(handle);
    });
  });
}

test('acquire (win32): an EPERM that never clears throws the last failing create error after exactly the bound plus one attempts, not a timeout (#3679)', () => {
  withLockDir((lockPath) => {
    let thrown: unknown;
    const attempts = withLockCreateInjection(
      'win32',
      () => 'EPERM',
      () => {
        try {
          acquireCloneLockAtPath(lockPath, 'agent-win', 60_000);
        } catch (error) {
          thrown = error;
        }
      },
    );
    assert.equal(attempts, CLONE_LOCK_WINDOWS_DENIED_RETRIES + 1);
    assert.ok(thrown instanceof Error);
    assert.ok(!(thrown instanceof CloneLockTimeoutError));
    assert.equal((thrown as NodeJS.ErrnoException).code, 'EPERM');
    assert.match(
      thrown.message,
      new RegExp(`injected on attempt ${CLONE_LOCK_WINDOWS_DENIED_RETRIES},`),
    );
  });
});

test('acquire (win32): a deadline shorter than the bound still throws the EPERM error, after the loop kept retrying (#3679)', () => {
  // Fake clock: attempts at t = 0, 200, 400 and 500 ms (the last wait is
  // clamped to the 100 ms left), then the deadline check throws.
  withLockDir((lockPath) => {
    let thrown: unknown;
    const attempts = withLockCreateInjection(
      'win32',
      () => 'EPERM',
      () => {
        try {
          acquireCloneLockAtPath(lockPath, 'agent-win', 500);
        } catch (error) {
          thrown = error;
        }
      },
    );
    assert.equal(attempts, 4);
    assert.ok(attempts < CLONE_LOCK_WINDOWS_DENIED_RETRIES + 1);
    assert.ok(thrown instanceof Error);
    assert.ok(!(thrown instanceof CloneLockTimeoutError));
    assert.equal((thrown as NodeJS.ErrnoException).code, 'EPERM');
  });
});

test('acquire (win32): an EEXIST ends a run of EPERM results and restarts the count (#3679)', () => {
  withLockDir((lockPath) => {
    let thrown: unknown;
    // Two denied creates, one lost round, then denied forever. Without a
    // restart the bound would trip on the denied create that follows the
    // lost round after BOUND - 2 more; with it, only after BOUND + 1.
    const attempts = withLockCreateInjection(
      'win32',
      (attempt) => (attempt === 2 ? 'EEXIST' : 'EPERM'),
      () => {
        try {
          acquireCloneLockAtPath(lockPath, 'agent-win', 60_000);
        } catch (error) {
          thrown = error;
        }
      },
    );
    assert.equal(attempts, 2 + 1 + CLONE_LOCK_WINDOWS_DENIED_RETRIES + 1);
    assert.equal((thrown as NodeJS.ErrnoException).code, 'EPERM');
  });
});

test('acquire (win32): a create that succeeds on the last allowed retry is acquired (#3679)', () => {
  withLockDir((lockPath) => {
    let handle: { path: string; token: string } | undefined;
    const attempts = withLockCreateInjection(
      'win32',
      (attempt) =>
        attempt < CLONE_LOCK_WINDOWS_DENIED_RETRIES ? 'EPERM' : null,
      () => {
        handle = acquireCloneLockAtPath(lockPath, 'agent-win', 60_000);
      },
    );
    assert.equal(attempts, CLONE_LOCK_WINDOWS_DENIED_RETRIES + 1);
    assert.ok(handle);
    releaseCloneLock(handle);
  });
});

test('acquire (win32): any other error code is still thrown at once (#3679)', () => {
  for (const code of ['ENOENT', 'EBUSY']) {
    withLockDir((lockPath) => {
      let thrown: unknown;
      const attempts = withLockCreateInjection(
        'win32',
        () => code,
        () => {
          try {
            acquireCloneLockAtPath(lockPath, 'agent-win', 60_000);
          } catch (error) {
            thrown = error;
          }
        },
      );
      assert.equal(attempts, 1, code);
      assert.equal((thrown as NodeJS.ErrnoException).code, code);
    });
  }
});

test('acquire (win32): a denied create followed only by lost rounds still ends in CloneLockTimeoutError, not the stale denied error (#3679)', () => {
  // Fake clock: the denied attempt at t = 0, a lost round at 200 ms and
  // another at 300 ms, where the deadline check throws.
  withLockDir((lockPath) => {
    let thrown: unknown;
    withLockCreateInjection(
      'win32',
      (attempt) => (attempt === 0 ? 'EPERM' : 'EEXIST'),
      () => {
        try {
          acquireCloneLockAtPath(lockPath, 'agent-win', 300);
        } catch (error) {
          thrown = error;
        }
      },
    );
    assert.ok(thrown instanceof CloneLockTimeoutError);
  });
});

test('acquire (linux): an injected EPERM is thrown on the first attempt, with no retry (#3679)', () => {
  withLockDir((lockPath) => {
    let thrown: unknown;
    const attempts = withLockCreateInjection(
      'linux',
      () => 'EPERM',
      () => {
        try {
          acquireCloneLockAtPath(lockPath, 'agent-posix', 60_000);
        } catch (error) {
          thrown = error;
        }
      },
    );
    assert.equal(attempts, 1);
    assert.equal((thrown as NodeJS.ErrnoException).code, 'EPERM');
  });
});

test('acquire (win32 and linux): an injected EEXIST still loses the round and retries as before (#3679)', () => {
  for (const platform of ['win32', 'linux'] as const) {
    withLockDir((lockPath) => {
      let handle: { path: string; token: string } | undefined;
      const attempts = withLockCreateInjection(
        platform,
        (attempt) => (attempt < 2 ? 'EEXIST' : null),
        () => {
          handle = acquireCloneLockAtPath(lockPath, 'agent-a', 60_000);
        },
      );
      assert.equal(attempts, 3, platform);
      assert.ok(handle, platform);
      releaseCloneLock(handle);
    });
  }
});
