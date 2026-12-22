import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  closeSync,
  mkdirSync,
  openSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildFlockArguments,
  findExecutableOnPath,
  LOCK_OPEN_FLAGS,
  resolveStateBase,
} from '../src/scripts/idd-local-admission.mts';
import {
  acquireHostLock,
  buildStatusDescription,
  type CommandExit,
  type CommandHandle,
  type CommandOptions,
  formatDuration,
  isAdmissionRefusal,
  LOCAL_CI_CONTEXT,
  LOCAL_DOCTOR_CONTEXT,
  type LocalCiOptions,
  type LocalCiOutcome,
  type LocalCiStatusDeps,
  runLocalCiStatus,
} from '../src/scripts/local-ci-status.mts';
import { normalizeStatusCheckRollupEntry } from '../src/scripts/pre-merge-readiness.mts';
import { summarizeRequiredChecks } from '../src/scripts/protocol-helpers.mts';
import { trackTempDirectories } from './temp-fixtures.mts';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const ROOT = '/work/pr-head';
const CI_ARGS = ['pnpm', 'run', 'ci:act'];
const DOCTOR_ARGS = ['pnpm', 'run', 'doctor:github'];
const QUEUED_LINE =
  'local-admission: pueue task 5 queued (group idd-skill-validate)\n';
/** The lock rows need a Linux host with `flock(1)` on PATH. */
const REAL_LOCK =
  process.platform === 'linux' &&
  findExecutableOnPath('flock', process.env) !== null;

const makeTempDirectory = trackTempDirectories();

interface CommandScript {
  code?: number | null;
  error?: string;
  /** Text written to stderr before the command exits. */
  output?: string[];
  /** Runs while the command is "running", before it exits. */
  during?: () => void;
}

interface World {
  platform: NodeJS.Platform;
  pr: { state: string; headRefOid: string; isCrossRepository: boolean };
  prReads: number;
  /** Replaces the pull request after this many reads of it, to model a push. */
  prAfterReads: { reads: number; headRefOid: string } | null;
  ghAuthenticated: boolean;
  head: string;
  dirty: boolean;
  dockerCode: number;
  actVersion: string;
  ci: CommandScript;
  doctor: CommandScript;
  postFailsFor: string | null;
  lockResult: ReturnType<NonNullable<LocalCiStatusDeps['acquireLock']>>;
  calls: string[];
  statusArgs: string[][];
  ghCalls: string[][];
  posts: Record<string, string>[];
  stderr: string;
  killed: string[];
  clock: number;
  lockWaits: number[];
  released: number;
}

function makeWorld(): World {
  const world: World = {
    platform: 'linux',
    pr: { state: 'OPEN', headRefOid: HEAD, isCrossRepository: false },
    prReads: 0,
    prAfterReads: null,
    ghAuthenticated: true,
    head: HEAD,
    dirty: false,
    dockerCode: 0,
    actVersion: 'act version 0.2.99',
    ci: { code: 0, output: [QUEUED_LINE] },
    doctor: { code: 0, output: [QUEUED_LINE, 'idd-doctor: ok\n'] },
    postFailsFor: null,
    lockResult: {
      kind: 'held',
      release: () => {
        world.released += 1;
      },
    },
    calls: [],
    statusArgs: [],
    ghCalls: [],
    posts: [],
    stderr: '',
    killed: [],
    clock: 1_000_000,
    lockWaits: [],
    released: 0,
  };
  return world;
}

/** A handle that has already exited: its output arrives, then `done` settles. */
function finishedHandle(
  script: CommandScript,
  options: CommandOptions,
  stdout = '',
): CommandHandle {
  const exit: CommandExit = {
    code: script.error === undefined ? (script.code ?? 0) : null,
    signal: null,
    error: script.error ?? null,
  };
  const done = Promise.resolve().then(() => {
    script.during?.();
    if (stdout !== '') options.onOutput('stdout', stdout);
    for (const chunk of script.output ?? []) options.onOutput('stderr', chunk);
    return exit;
  });
  return { done, kill: () => {} };
}

function makeDeps(world: World): LocalCiStatusDeps & { signals: EventEmitter } {
  const signals = new EventEmitter();
  return {
    env: { PATH: '' },
    platform: world.platform,
    homedir: '/home/test',
    cwd: ROOT,
    execPath: '/usr/bin/node',
    gh: (args) => {
      world.ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') {
        world.prReads += 1;
        const moved =
          world.prAfterReads !== null &&
          world.prReads > world.prAfterReads.reads;
        return JSON.stringify({
          ...world.pr,
          headRefOid: moved
            ? (world.prAfterReads?.headRefOid ?? world.pr.headRefOid)
            : world.pr.headRefOid,
        });
      }
      if (args[0] === 'auth') {
        if (!world.ghAuthenticated) throw new Error('not logged in');
        return '';
      }
      if (args[0] === 'api') {
        const fields: Record<string, string> = { url: String(args[3]) };
        for (let i = 4; i < args.length; i += 2) {
          const [key, ...rest] = String(args[i + 1]).split('=');
          fields[key as string] = rest.join('=');
        }
        if (world.postFailsFor === fields.context) {
          throw new Error('HTTP 422');
        }
        world.posts.push(fields);
        return '{}';
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    },
    run: (command, args, options) => {
      world.calls.push([command, ...args].join(' '));
      if (command === 'git' && args[0] === 'rev-parse') {
        return finishedHandle({}, options, `${ROOT}\n${world.head}\n`);
      }
      if (command === 'git' && args[0] === 'status') {
        world.statusArgs.push([...args]);
        return finishedHandle({}, options, world.dirty ? ' M file.txt\n' : '');
      }
      if (command === 'docker') {
        return finishedHandle({ code: world.dockerCode }, options, '27.0.1\n');
      }
      if (command === 'act') {
        return finishedHandle({}, options, `${world.actVersion}\n`);
      }
      assert.equal(command, '/usr/bin/node');
      assert.deepEqual(args.slice(0, 2), [
        'scripts/idd-local-admission.mjs',
        '--',
      ]);
      const rest = args.slice(2);
      const key = rest.join(' ');
      assert.ok(
        key === CI_ARGS.join(' ') || key === DOCTOR_ARGS.join(' '),
        `unexpected admitted command: ${key}`,
      );
      const script = key === CI_ARGS.join(' ') ? world.ci : world.doctor;
      const handle = finishedHandle(script, options);
      return {
        done: handle.done.then((exit) => {
          world.clock += 60_000;
          return exit;
        }),
        kill: (signal) => {
          world.killed.push(signal);
        },
      };
    },
    now: () => world.clock,
    stderr: (text) => {
      world.stderr += text;
    },
    signals,
    acquireLock: (waitMs) => {
      world.lockWaits.push(waitMs);
      return world.lockResult;
    },
  };
}

const OPTIONS: LocalCiOptions = { pr: 77, apply: false, lockWaitMs: 5000 };

async function run(
  world: World,
  options: Partial<LocalCiOptions> = {},
): Promise<LocalCiOutcome> {
  return runLocalCiStatus({ ...OPTIONS, ...options }, makeDeps(world));
}

function commandsRun(world: World): string[] {
  return world.calls.filter((call) => call.includes('idd-local-admission'));
}

// --- preconditions -------------------------------------------------------

test('a pass without --apply reports both contexts as success and posts nothing', async () => {
  const world = makeWorld();
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 0);
  assert.equal(report.reason, null);
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.tested, HEAD);
  assert.deepEqual(
    report.statuses.map((s) => [s.context, s.state, s.exitCode]),
    [
      [LOCAL_CI_CONTEXT, 'success', 0],
      [LOCAL_DOCTOR_CONTEXT, 'success', 0],
    ],
  );
  assert.deepEqual(report.posted, []);
  assert.deepEqual(world.posts, []);
  assert.equal(
    world.ghCalls.some((call) => call[0] === 'api'),
    false,
  );
  assert.equal(world.released, 1);
});

test('a closed pull request is refused before any command runs', async () => {
  const world = makeWorld();
  world.pr.state = 'MERGED';
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'precondition');
  assert.equal(report.tested, null);
  assert.deepEqual(world.calls, []);
  assert.deepEqual(world.lockWaits, []);
});

test('a pull request from a fork is refused', async () => {
  const world = makeWorld();
  world.pr.isCrossRepository = true;
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'precondition');
  assert.match(report.detail ?? '', /fork/u);
  assert.deepEqual(world.posts, []);
});

test('a non-Linux platform is refused before the pull request is read', async () => {
  const world = makeWorld();
  world.platform = 'win32';
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'precondition');
  assert.equal(world.prReads, 0);
  assert.deepEqual(world.calls, []);
});

test('a dirty checkout is refused', async () => {
  const world = makeWorld();
  world.dirty = true;
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'precondition');
  assert.deepEqual(commandsRun(world), []);
});

test('the cleanliness check lists untracked files whatever the git configuration says', async () => {
  const world = makeWorld();
  await run(world);

  assert.ok(world.statusArgs.length >= 3);
  for (const args of world.statusArgs) {
    assert.deepEqual(args, ['status', '--porcelain', '--untracked-files=all']);
  }
});

test('a checkout that is not at the pull request head is refused', async () => {
  const world = makeWorld();
  world.head = OTHER_HEAD;
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'precondition');
  assert.match(report.detail ?? '', new RegExp(HEAD, 'u'));
  assert.deepEqual(commandsRun(world), []);
});

test('an unreadable pull request is an infrastructure refusal', async () => {
  const world = makeWorld();
  const deps = makeDeps(world);
  deps.gh = () => {
    throw new Error('HTTP 502');
  };
  const { exitCode, report } = await runLocalCiStatus(OPTIONS, deps);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'infrastructure');
});

test('Docker that does not answer is an infrastructure refusal', async () => {
  const world = makeWorld();
  world.dockerCode = 1;
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'infrastructure');
  assert.match(report.detail ?? '', /docker/iu);
  assert.deepEqual(world.lockWaits, []);
});

test('a gh that is not authenticated is an infrastructure refusal', async () => {
  const world = makeWorld();
  world.ghAuthenticated = false;
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'infrastructure');
  assert.deepEqual(world.posts, []);
});

test('a lock that refuses stops the run with its own reason', async () => {
  for (const reason of ['lock-timeout', 'infrastructure'] as const) {
    const world = makeWorld();
    world.lockResult = { kind: 'refused', reason, detail: 'no lock' };
    const { exitCode, report } = await run(world, { apply: true });

    assert.equal(exitCode, 2);
    assert.equal(report.reason, reason);
    assert.deepEqual(world.lockWaits, [OPTIONS.lockWaitMs]);
    assert.deepEqual(commandsRun(world), []);
    assert.deepEqual(world.posts, []);
  }
});

// --- admission refusals ---------------------------------------------------

test('admission refusals are infrastructure, never a command result', async () => {
  const refusals: [number, string][] = [
    [69, 'local-admission: pueue daemon is not accepting commands\n'],
    [75, 'local-admission: wait expired; command not started\n'],
    [3, 'local-admission: command may have started\n'],
    [2, 'local-admission: pueue error: broken pipe\n'],
    [127, 'local-admission: cannot start pnpm\n'],
  ];
  for (const [code, line] of refusals) {
    const world = makeWorld();
    world.ci = { code, output: [QUEUED_LINE, line] };
    const { exitCode, report } = await run(world, { apply: true });

    assert.equal(exitCode, 2, line);
    assert.equal(report.reason, 'infrastructure', line);
    assert.deepEqual(world.posts, [], line);
    assert.equal(commandsRun(world).length, 1, 'doctor must not start');
  }
});

test('a doctor admission refusal posts nothing, not even the ci result', async () => {
  const world = makeWorld();
  world.doctor = {
    code: 75,
    output: ['local-admission: wait expired; command not started\n'],
  };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'infrastructure');
  assert.deepEqual(world.posts, []);
});

test('a command exit 2 whose only admission line is queued is a command failure', async () => {
  const world = makeWorld();
  world.ci = { code: 2, output: [QUEUED_LINE, 'tests failed\n'] };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 1);
  assert.equal(report.reason, null);
  assert.deepEqual(
    report.statuses.map((s) => [s.context, s.state]),
    [
      [LOCAL_CI_CONTEXT, 'failure'],
      [LOCAL_DOCTOR_CONTEXT, 'success'],
    ],
  );
  assert.deepEqual(
    world.posts.map((post) => [post.context, post.state]),
    [
      [LOCAL_CI_CONTEXT, 'failure'],
      [LOCAL_DOCTOR_CONTEXT, 'success'],
    ],
  );
});

test('a command that cannot be spawned is an infrastructure refusal', async () => {
  const world = makeWorld();
  world.ci = { error: 'spawn ENOENT' };
  const { exitCode, report } = await run(world);

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'infrastructure');
});

test('isAdmissionRefusal reads the exit code together with the admission lines', () => {
  const queued = ['local-admission: pueue task 1 queued'];
  assert.equal(isAdmissionRefusal(0, queued), false);
  assert.equal(isAdmissionRefusal(1, ['command not started']), false);
  assert.equal(isAdmissionRefusal(2, queued), false);
  assert.equal(isAdmissionRefusal(69, queued), false);
  assert.equal(isAdmissionRefusal(127, queued), false);
  assert.equal(isAdmissionRefusal(null, ['command not started']), false);
  assert.equal(
    isAdmissionRefusal(126, ['local-admission: cannot start x']),
    true,
  );
  assert.equal(isAdmissionRefusal(2, ['pueue error: x']), true);
});

// --- the tree and the head move while the command runs --------------------

test('a tree changed by the command posts nothing (tree-changed)', async () => {
  const world = makeWorld();
  world.ci = { code: 0, during: () => (world.dirty = true) };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'tree-changed');
  assert.deepEqual(world.posts, []);
  assert.equal(commandsRun(world).length, 1);
});

test('a HEAD moved by the command posts nothing (tree-changed)', async () => {
  const world = makeWorld();
  world.doctor = { code: 0, during: () => (world.head = OTHER_HEAD) };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'tree-changed');
  assert.deepEqual(world.posts, []);
});

test('a pull request head that moved while the commands ran posts nothing (head-moved)', async () => {
  const world = makeWorld();
  // Reads: precondition 1, after ci 2, after doctor 3; the push lands after 2.
  world.prAfterReads = { reads: 2, headRefOid: OTHER_HEAD };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'head-moved');
  assert.match(report.detail ?? '', new RegExp(OTHER_HEAD, 'u'));
  assert.deepEqual(world.posts, []);
});

test('a pull request that closed while the commands ran posts nothing', async () => {
  const world = makeWorld();
  const deps = makeDeps(world);
  const gh = deps.gh;
  let reads = 0;
  deps.gh = (args) => {
    if (args[0] === 'pr') {
      reads += 1;
      if (reads > 1) {
        return JSON.stringify({
          state: 'CLOSED',
          headRefOid: HEAD,
          isCrossRepository: false,
        });
      }
    }
    return gh(args);
  };
  const { exitCode, report } = await runLocalCiStatus(
    { ...OPTIONS, apply: true },
    deps,
  );

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'precondition');
  assert.deepEqual(world.posts, []);
});

// --- posting --------------------------------------------------------------

test('--apply posts exactly the two statuses on the tested commit', async () => {
  const world = makeWorld();
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 0);
  assert.deepEqual(report.posted, [LOCAL_CI_CONTEXT, LOCAL_DOCTOR_CONTEXT]);
  assert.deepEqual(report.notPosted, []);
  assert.equal(world.posts.length, 2);
  for (const post of world.posts) {
    assert.equal(post.url, `repos/{owner}/{repo}/statuses/${HEAD}`);
    assert.equal(post.state, 'success');
    assert.match(post.description ?? '', /^act version 0\.2\.99, 1m0s$/u);
  }
  assert.deepEqual(
    world.ghCalls
      .filter((call) => call[0] === 'api')
      .map((call) => call.slice(0, 3)),
    [
      ['api', '--method', 'POST'],
      ['api', '--method', 'POST'],
    ],
  );
});

test('a failed ci:act posts failure for local/ci only and exits 1', async () => {
  const world = makeWorld();
  world.ci = { code: 1, output: [QUEUED_LINE, 'lint failed\n'] };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 1);
  assert.equal(report.reason, null);
  assert.deepEqual(
    world.posts.map((post) => [post.context, post.state]),
    [
      [LOCAL_CI_CONTEXT, 'failure'],
      [LOCAL_DOCTOR_CONTEXT, 'success'],
    ],
  );
  assert.match(world.stderr, /lint failed/u);
});

test('doctor output that says github checks skipped is a failure even at exit 0', async () => {
  const world = makeWorld();
  world.doctor = {
    code: 0,
    // The marker is split over two chunks to cover a chunk ending mid-line.
    output: [
      QUEUED_LINE,
      'idd-doctor: gh unavailable, github che',
      'cks skipped\n',
    ],
  };
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 1);
  assert.deepEqual(
    report.statuses.map((s) => [s.context, s.state, s.exitCode]),
    [
      [LOCAL_CI_CONTEXT, 'success', 0],
      [LOCAL_DOCTOR_CONTEXT, 'failure', 0],
    ],
  );
  assert.deepEqual(
    world.posts.map((post) => post.state),
    ['success', 'failure'],
  );
});

test('the skipped marker in the ci output does not fail local/idd-doctor', async () => {
  const world = makeWorld();
  world.ci = { code: 0, output: ['github checks skipped\n'] };
  const { exitCode } = await run(world);

  assert.equal(exitCode, 0);
});

test('a status that cannot be posted gives post-failed, exit 1, and names what is missing', async () => {
  const world = makeWorld();
  world.postFailsFor = LOCAL_DOCTOR_CONTEXT;
  const { exitCode, report } = await run(world, { apply: true });

  assert.equal(exitCode, 1);
  assert.equal(report.reason, 'post-failed');
  assert.deepEqual(report.posted, [LOCAL_CI_CONTEXT]);
  assert.deepEqual(report.notPosted, [LOCAL_DOCTOR_CONTEXT]);
  assert.match(world.stderr, /posting local\/idd-doctor failed/u);
});

test('both commands output is copied to stderr line by line, and the lock is released', async () => {
  const world = makeWorld();
  world.ci = { code: 0, output: ['first\nsec', 'ond\n'] };
  await run(world);

  assert.match(world.stderr, /first\nsecond\n/u);
  assert.equal(world.released, 1);
});

test('a signal stops the command with SIGTERM, posts nothing, and releases the lock', async () => {
  const world = makeWorld();
  const deps = makeDeps(world);
  world.ci = {
    code: 143,
    during: () => {
      deps.signals.emit('SIGTERM');
    },
  };
  const { exitCode, report } = await runLocalCiStatus(
    { ...OPTIONS, apply: true },
    deps,
  );

  assert.equal(exitCode, 2);
  assert.equal(report.reason, 'infrastructure');
  assert.match(report.detail ?? '', /SIGTERM/u);
  assert.deepEqual(world.killed, ['SIGTERM']);
  assert.deepEqual(world.posts, []);
  assert.equal(world.released, 1);
  assert.equal(deps.signals.listenerCount('SIGTERM'), 0);
  assert.equal(deps.signals.listenerCount('SIGINT'), 0);
});

test('a signal that arrives during the final check posts nothing', async () => {
  const world = makeWorld();
  const deps = makeDeps(world);
  const run = deps.run;
  deps.run = (command, args, options) => {
    // The third `git status` is the check after the doctor command.
    if (
      command === 'git' &&
      args[0] === 'status' &&
      world.calls.filter((call) => call.startsWith('git status')).length === 2
    ) {
      deps.signals.emit('SIGINT');
    }
    return run(command, args, options);
  };
  const { exitCode, report } = await runLocalCiStatus(
    { ...OPTIONS, apply: true },
    deps,
  );

  assert.equal(exitCode, 2);
  assert.match(report.detail ?? '', /SIGINT/u);
  assert.deepEqual(world.posts, []);
  assert.equal(world.released, 1);
});

// --- small pure helpers ----------------------------------------------------

test('formatDuration and buildStatusDescription stay within the 140-character limit', () => {
  assert.equal(formatDuration(2_232_000), '37m12s');
  assert.equal(formatDuration(0), '0m0s');
  assert.equal(formatDuration(-5), '0m0s');
  assert.equal(
    buildStatusDescription('act version 0.2.99', 2_232_000),
    'act version 0.2.99, 37m12s',
  );
  assert.equal(buildStatusDescription('x'.repeat(500), 1000).length, 140);
});

// --- the two contexts satisfy a ruleset that requires them -----------------

const requiredLocalContexts = [
  {
    type: 'required_status_checks',
    parameters: {
      required_status_checks: [
        { context: LOCAL_CI_CONTEXT },
        { context: LOCAL_DOCTOR_CONTEXT },
      ],
    },
  },
];

function rollup(ciState: string) {
  return [
    {
      __typename: 'StatusContext',
      context: LOCAL_CI_CONTEXT,
      state: ciState,
    },
    {
      __typename: 'StatusContext',
      context: LOCAL_DOCTOR_CONTEXT,
      state: 'SUCCESS',
    },
    ...['lint', 'idd-doctor', 'pnpm-boundary'].map((name) => ({
      __typename: 'CheckRun',
      name,
      status: 'COMPLETED',
      conclusion: 'FAILURE',
    })),
  ].map(normalizeStatusCheckRollupEntry);
}

test('both local statuses satisfy a ruleset that requires them, beside failed Actions check runs', () => {
  const summary = summarizeRequiredChecks(
    rollup('SUCCESS'),
    requiredLocalContexts,
    {},
  );

  assert.equal(summary.status, 'success');
  assert.equal(summary.requiredChecksPassing, true);
});

test('a failed local/ci makes the same ruleset read failed', () => {
  const summary = summarizeRequiredChecks(
    rollup('FAILURE'),
    requiredLocalContexts,
    {},
  );

  assert.equal(summary.status, 'failed');
  assert.equal(summary.requiredChecksPassing, false);
});

// --- the real host lock ------------------------------------------------------

function lockHarness() {
  const state = makeTempDirectory(join(tmpdir(), '5650-state-'));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_STATE_HOME: state };
  const deps = { env, platform: 'linux' as const, homedir: '/home/test' };
  const base = resolveStateBase(env, 'linux', '/home/test');
  const dir = join(base, 'idd-skill', 'local-ci-status');
  return { deps, base, dir, lockPath: join(dir, 'run.lock') };
}

test('the host lock is exclusive, times out for a second run, and frees on release', {
  skip: !REAL_LOCK,
}, () => {
  const { deps } = lockHarness();
  const first = acquireHostLock(deps, 2000);
  assert.equal(first.kind, 'held');

  const second = acquireHostLock(deps, 1000);
  assert.equal(second.kind, 'refused');
  if (second.kind === 'refused') {
    assert.equal(second.reason, 'lock-timeout');
  }

  if (first.kind === 'held') first.release();
  const third = acquireHostLock(deps, 1000);
  assert.equal(third.kind, 'held');
  if (third.kind === 'held') third.release();
});

test('a lock directory that is a symbolic link is refused', {
  skip: !REAL_LOCK,
}, () => {
  const { deps, dir } = lockHarness();
  const target = makeTempDirectory(join(tmpdir(), '5650-target-'));
  mkdirSync(join(dir, '..'), { recursive: true });
  symlinkSync(target, dir);

  const result = acquireHostLock(deps, 1000);
  assert.equal(result.kind, 'refused');
  if (result.kind === 'refused') {
    assert.equal(result.reason, 'infrastructure');
  }
});

test('a lock file that is a symbolic link is refused', {
  skip: !REAL_LOCK,
}, () => {
  const { deps, dir, lockPath } = lockHarness();
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'elsewhere');
  writeFileSync(target, '');
  symlinkSync(target, lockPath);

  const result = acquireHostLock(deps, 1000);
  assert.equal(result.kind, 'refused');
  if (result.kind === 'refused') {
    assert.equal(result.reason, 'infrastructure');
  }
});

test('a lock file that is a FIFO is refused', {
  skip: !REAL_LOCK || findExecutableOnPath('mkfifo', process.env) === null,
}, () => {
  const { deps, dir, lockPath } = lockHarness();
  mkdirSync(dir, { recursive: true });
  const made = spawnSync('mkfifo', [lockPath]);
  assert.equal(made.status, 0);

  const result = acquireHostLock(deps, 1000);
  assert.equal(result.kind, 'refused');
  if (result.kind === 'refused') {
    assert.equal(result.reason, 'infrastructure');
    assert.match(result.detail, /regular file/u);
  }
});

test('a host without flock on PATH is an infrastructure refusal', () => {
  const empty = makeTempDirectory(join(tmpdir(), '5650-path-'));
  const result = acquireHostLock(
    { env: { PATH: empty }, platform: 'linux', homedir: '/home/test' },
    1000,
  );

  assert.equal(result.kind, 'refused');
  if (result.kind === 'refused') {
    assert.equal(result.reason, 'infrastructure');
    assert.match(result.detail, /flock/u);
  }
});

test('a held lock that another open file description took is seen as contended', {
  skip: !REAL_LOCK,
}, () => {
  const { deps, dir, lockPath } = lockHarness();
  mkdirSync(dir, { recursive: true });
  const fd = openSync(lockPath, LOCK_OPEN_FLAGS, 0o666);
  try {
    const taken = spawnSync('flock', buildFlockArguments(1000), {
      stdio: ['ignore', 'ignore', 'pipe', fd],
    });
    assert.equal(taken.status, 0);
    const result = acquireHostLock(deps, 1000);
    assert.equal(result.kind, 'refused');
    if (result.kind === 'refused') {
      assert.equal(result.reason, 'lock-timeout');
    }
  } finally {
    closeSync(fd);
  }
});
