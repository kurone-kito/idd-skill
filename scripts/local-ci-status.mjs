#!/usr/bin/env node
// idd-generated-from: src/scripts/local-ci-status.mts
//
// The scripts/local-ci-status.mjs copy is generated from this file by
// `pnpm run build`. Edit this source, never the generated copy.
// Repository-local poster of local CI results as commit statuses (#5650, under
// roadmap #5647). While GitHub Actions cannot run, two local commands stand in
// for the jobs behind the old required checks: `pnpm run ci:act` (the `lint`,
// `pnpm-boundary`, and Node 22 floor jobs under act) and `pnpm run
// doctor:github` (the command of the `idd-doctor` workflow, on the host). This
// helper runs both on a clean checkout of one open, same-repository pull
// request's head, under a host lock and the host's validation slot, and with
// `--apply` posts the statuses `local/ci` and `local/idd-doctor` on the tested
// commit. A status never vouches for a commit that was not the one tested. It
// does not ship to adopters.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { homedir as userHomedir } from 'node:os';
import { join } from 'node:path';
import { parseCanonicalIntegerOrThrow, parseCliArgs } from './cli-args.mjs';
import { ghText } from './gh-exec.mjs';
import {
  applyHelperCliOutcomeWhenDisabled,
  isHelperErrorEnvelopeEnabled,
  markCliUsageError,
  runHelperCli,
} from './helper-cli-runner.mjs';
import {
  buildFlockArguments,
  findExecutableOnPath,
  LOCK_OPEN_FLAGS,
  resolveStateBase,
} from './idd-local-admission.mjs';
/** Context of the commit status that `pnpm run ci:act` produces. */
export const LOCAL_CI_CONTEXT = 'local/ci';
/** Context of the commit status that `pnpm run doctor:github` produces. */
export const LOCAL_DOCTOR_CONTEXT = 'local/idd-doctor';
/** Minutes to wait for the host lock when `--lock-wait` is absent. */
const DEFAULT_LOCK_WAIT_MINUTES = 120;
/** GitHub rejects a commit status description longer than this. */
const DESCRIPTION_LIMIT = 140;
/** `idd-doctor` prints this and exits 0 when it cannot use `gh`. */
const DOCTOR_SKIPPED_MARKER = 'github checks skipped';
const LOCK_PARENT_DIRECTORY = 'idd-skill';
const LOCK_DIRECTORY = 'local-ci-status';
const LOCK_FILE_NAME = 'run.lock';
/** `flock --conflict-exit-code` value: the wait ended without the lock. */
const LOCK_TIMEOUT_EXIT_CODE = 75;
const FULL_SHA = /^[0-9a-f]{40}$/iu;
const LOCAL_CI_STATUS_FLAG_SPEC = {
  '--help': { type: 'boolean', short: 'h' },
  '--pr': { type: 'string' },
  '--apply': { type: 'boolean' },
  '--lock-wait': { type: 'string' },
};
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
/** Splits a stream into lines, keeping a partial last line for the next chunk. */
class LineScanner {
  carry = '';
  onLine;
  constructor(onLine) {
    this.onLine = onLine;
  }
  push(chunk) {
    const parts = `${this.carry}${chunk}`.split(/\r?\n/u);
    this.carry = parts.pop() ?? '';
    for (const line of parts) this.onLine(line);
  }
  end() {
    if (this.carry === '') return;
    const last = this.carry;
    this.carry = '';
    this.onLine(last);
  }
}
/** `37m12s` for 2 232 000 ms; seconds are never padded. */
export function formatDuration(milliseconds) {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  return `${Math.floor(total / 60)}m${total % 60}s`;
}
/** The description of a status: the act version line, then the run time. */
export function buildStatusDescription(actVersion, durationMs) {
  return `${actVersion}, ${formatDuration(durationMs)}`.slice(
    0,
    DESCRIPTION_LIMIT,
  );
}
/**
 * True when an exit code, with the `local-admission:` lines of the same run,
 * says the admission helper refused or lost the command instead of the command
 * giving its own result. A `queued` line alone is printed on every admitted
 * run, so it never decides.
 */
export function isAdmissionRefusal(exitCode, admissionLines) {
  if (exitCode === null) return false;
  const mentions = (text) => admissionLines.some((line) => line.includes(text));
  if (exitCode === 2 || exitCode === 3 || exitCode === 69 || exitCode === 75) {
    return (
      mentions('command not started') ||
      mentions('command may have started') ||
      mentions('pueue daemon is not accepting commands') ||
      mentions('pueue error:')
    );
  }
  if (exitCode === 126 || exitCode === 127) {
    return mentions('local-admission: cannot start');
  }
  return false;
}
/** The production {@link CommandRunner}: an asynchronous `spawn` with piped output. */
export function spawnCommand(command, args, options) {
  let child;
  const done = new Promise((resolve) => {
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: null, signal: null, error: errorMessage(error) });
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      options.onOutput('stdout', chunk);
    });
    child.stderr?.on('data', (chunk) => {
      options.onOutput('stderr', chunk);
    });
    child.once('error', (error) => {
      // `error` also reports a failed `kill`; the command then still runs,
      // and only `close` ends it.
      if (child?.pid === undefined) {
        resolve({ code: null, signal: null, error: error.message });
      }
    });
    child.once('close', (code, signal) => {
      resolve({ code, signal, error: null });
    });
  });
  return {
    done,
    kill: (signal) => {
      try {
        child?.kill(signal);
      } catch {
        // The command may already have exited.
      }
    },
  };
}
export function defaultDependencies() {
  return {
    env: process.env,
    platform: process.platform,
    homedir: userHomedir(),
    cwd: process.cwd(),
    execPath: process.execPath,
    gh: (args) => ghText(args),
    run: spawnCommand,
    now: () => Date.now(),
    stderr: (text) => {
      process.stderr.write(text);
    },
    signals: process,
  };
}
/** Runs a short command and returns what it printed to stdout. */
async function capture(deps, command, args, cwd) {
  let stdout = '';
  const handle = deps.run(command, args, {
    cwd,
    env: deps.env,
    onOutput: (stream, chunk) => {
      if (stream === 'stdout') stdout += chunk;
    },
  });
  const exit = await handle.done;
  return { code: exit.code, stdout, error: exit.error };
}
function readPullRequest(deps, pr) {
  const raw = JSON.parse(
    deps.gh([
      'pr',
      'view',
      String(pr),
      '--json',
      'state,headRefOid,isCrossRepository',
    ]),
  );
  const facts = raw;
  if (
    facts === null ||
    typeof facts.state !== 'string' ||
    typeof facts.headRefOid !== 'string' ||
    !FULL_SHA.test(facts.headRefOid) ||
    typeof facts.isCrossRepository !== 'boolean'
  ) {
    throw new Error('gh pr view returned an unexpected shape');
  }
  return {
    state: facts.state,
    headRefOid: facts.headRefOid.toLowerCase(),
    isCrossRepository: facts.isCrossRepository,
  };
}
/** The checkout's top level, its `HEAD`, and whether the tree is clean. */
async function inspectCheckout(deps, cwd) {
  const revisions = await capture(
    deps,
    'git',
    ['rev-parse', '--show-toplevel', 'HEAD'],
    cwd,
  );
  if (revisions.code !== 0) {
    return {
      kind: 'error',
      detail: `git rev-parse failed${revisions.error === null ? '' : `: ${revisions.error}`}`,
    };
  }
  const [root, head] = revisions.stdout.trim().split(/\r?\n/u);
  if (
    root === undefined ||
    root === '' ||
    head === undefined ||
    !FULL_SHA.test(head)
  ) {
    return {
      kind: 'error',
      detail: 'git rev-parse printed an unexpected answer',
    };
  }
  // `--untracked-files=all` makes the answer independent of the operator's
  // `status.showUntrackedFiles` setting: act copies untracked files too.
  const status = await capture(
    deps,
    'git',
    ['status', '--porcelain', '--untracked-files=all'],
    root,
  );
  if (status.code !== 0) {
    return {
      kind: 'error',
      detail: `git status failed${status.error === null ? '' : `: ${status.error}`}`,
    };
  }
  return {
    kind: 'ok',
    root,
    head: head.toLowerCase(),
    clean: status.stdout.length === 0,
  };
}
function lockRefusal(detail) {
  return { kind: 'refused', reason: 'infrastructure', detail };
}
/**
 * Takes the exclusive host lock `<state base>/idd-skill/local-ci-status/run.lock`.
 * Both directories are `lstat`ed before any creation and again after it, and
 * the file is opened with `O_NOFOLLOW`, as `openLockFile` in
 * `idd-local-admission.mts` does. `flock` then locks the helper's own open
 * descriptor, which keeps the lock until the helper exits, even when it is
 * killed. The helper never writes to or removes the lock file.
 */
export function acquireHostLock(deps, lockWaitMs) {
  const flockPath = findExecutableOnPath('flock', deps.env);
  if (flockPath === null) return lockRefusal('flock is not on PATH');
  const base = resolveStateBase(deps.env, deps.platform, deps.homedir);
  const parentDir = join(base, LOCK_PARENT_DIRECTORY);
  const lockDir = join(parentDir, LOCK_DIRECTORY);
  const lockPath = join(lockDir, LOCK_FILE_NAME);
  const directories = [parentDir, lockDir];
  try {
    for (const dir of directories) {
      const info = lstatSync(dir, { throwIfNoEntry: false });
      if (info !== undefined && !info.isDirectory()) {
        return lockRefusal(`${dir} is a symbolic link or not a directory`);
      }
    }
    mkdirSync(base, { recursive: true });
    for (const dir of directories) {
      try {
        mkdirSync(dir);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    for (const dir of directories) {
      if (!lstatSync(dir).isDirectory()) {
        return lockRefusal(`${dir} is a symbolic link or not a directory`);
      }
    }
  } catch (error) {
    return lockRefusal(`cannot create ${lockDir}: ${errorMessage(error)}`);
  }
  let fd;
  try {
    fd = openSync(lockPath, LOCK_OPEN_FLAGS, 0o666);
  } catch (error) {
    return lockRefusal(`cannot open ${lockPath}: ${errorMessage(error)}`);
  }
  try {
    if (!fstatSync(fd).isFile()) {
      closeSync(fd);
      return lockRefusal(`${lockPath} is not a regular file`);
    }
    const waited = spawnSync(flockPath, buildFlockArguments(lockWaitMs), {
      stdio: ['ignore', 'ignore', 'pipe', fd],
      env: deps.env,
    });
    if (waited.status === 0) {
      return {
        kind: 'held',
        release: () => {
          try {
            closeSync(fd);
          } catch {
            // The descriptor may already be closed.
          }
        },
      };
    }
    closeSync(fd);
    if (waited.status === LOCK_TIMEOUT_EXIT_CODE) {
      return {
        kind: 'refused',
        reason: 'lock-timeout',
        detail: `another run holds ${lockPath}; the wait of ${Math.ceil(lockWaitMs / 1000)} s ended`,
      };
    }
    return lockRefusal(
      `flock failed on ${lockPath}${waited.error === undefined ? '' : `: ${waited.error.message}`}`,
    );
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed above.
    }
    return lockRefusal(`cannot lock ${lockPath}: ${errorMessage(error)}`);
  }
}
/**
 * The whole run. Every refusal returns exit 2 with a `reason` and posts
 * nothing; a failed command gives exit 1; a clean pass gives exit 0.
 */
export async function runLocalCiStatus(options, deps) {
  const report = {
    pr: options.pr,
    tested: null,
    mode: options.apply ? 'apply' : 'dry-run',
    reason: null,
    detail: null,
    statuses: [],
    posted: [],
    notPosted: [],
  };
  const stop = (reason, detail) => {
    report.reason = reason;
    report.detail = detail;
    return { exitCode: reason === 'post-failed' ? 1 : 2, report };
  };
  if (deps.platform !== 'linux') {
    return stop(
      'precondition',
      `the platform is ${deps.platform}; act and flock are used only on linux`,
    );
  }
  let pull;
  try {
    pull = readPullRequest(deps, options.pr);
  } catch (error) {
    return stop(
      'infrastructure',
      `cannot read pull request #${options.pr}: ${errorMessage(error)}`,
    );
  }
  if (pull.state !== 'OPEN') {
    return stop(
      'precondition',
      `pull request #${options.pr} is ${pull.state}, not OPEN`,
    );
  }
  if (pull.isCrossRepository) {
    return stop(
      'precondition',
      `pull request #${options.pr} comes from a fork; its code is never run here`,
    );
  }
  const tested = pull.headRefOid;
  report.tested = tested;
  const first = await inspectCheckout(deps, deps.cwd);
  if (first.kind === 'error') return stop('infrastructure', first.detail);
  if (!first.clean) {
    return stop(
      'precondition',
      'the checkout has staged, unstaged, or untracked files; act would test something other than the pull request head',
    );
  }
  if (first.head !== tested) {
    return stop(
      'precondition',
      `the checkout is at ${first.head}, not the pull request head ${tested}`,
    );
  }
  const root = first.root;
  const docker = await capture(
    deps,
    'docker',
    ['info', '--format', '{{.ServerVersion}}'],
    root,
  );
  if (docker.code !== 0) {
    return stop(
      'infrastructure',
      `docker does not answer${docker.error === null ? '' : `: ${docker.error}`}`,
    );
  }
  const act = await capture(deps, 'act', ['--version'], root);
  const actVersion = act.stdout.trim().split(/\r?\n/u)[0] ?? '';
  if (act.code !== 0 || actVersion === '') {
    return stop(
      'infrastructure',
      `act does not run${act.error === null ? '' : `: ${act.error}`}`,
    );
  }
  try {
    deps.gh(['auth', 'status']);
  } catch (error) {
    return stop(
      'infrastructure',
      `gh is not authenticated: ${errorMessage(error)}`,
    );
  }
  const lock = (deps.acquireLock ?? ((ms) => acquireHostLock(deps, ms)))(
    options.lockWaitMs,
  );
  if (lock.kind === 'refused') return stop(lock.reason, lock.detail);
  let current = null;
  let interrupted = null;
  const onSigint = () => {
    interrupted = 'SIGINT';
    current?.kill('SIGTERM');
  };
  const onSigterm = () => {
    interrupted = 'SIGTERM';
    current?.kill('SIGTERM');
  };
  deps.signals.on('SIGINT', onSigint);
  deps.signals.on('SIGTERM', onSigterm);
  try {
    const stopIfInterrupted = () =>
      interrupted === null
        ? null
        : stop(
            'infrastructure',
            `interrupted by ${interrupted}; nothing was posted`,
          );
    const runStreamed = async (args, watchSkipped) => {
      const admissionLines = [];
      let doctorSkipped = false;
      const scan = (line) => {
        if (line.trimStart().startsWith('local-admission:'))
          admissionLines.push(line);
        if (watchSkipped && line.includes(DOCTOR_SKIPPED_MARKER))
          doctorSkipped = true;
      };
      const scanners = {
        stdout: new LineScanner(scan),
        stderr: new LineScanner(scan),
      };
      const startedAt = deps.now();
      current = deps.run(
        deps.execPath,
        ['scripts/idd-local-admission.mjs', '--', ...args],
        {
          cwd: root,
          env: deps.env,
          onOutput: (stream, chunk) => {
            deps.stderr(chunk);
            scanners[stream].push(chunk);
          },
        },
      );
      if (interrupted !== null) current.kill('SIGTERM');
      const exit = await current.done;
      current = null;
      scanners.stdout.end();
      scanners.stderr.end();
      return {
        exit,
        admissionLines,
        doctorSkipped,
        durationMs: deps.now() - startedAt,
      };
    };
    /** The refusal outcome of a streamed command, or null when it gave its own result. */
    const refusalOf = (name, streamed) => {
      if (streamed.exit.error !== null) {
        return stop(
          'infrastructure',
          `${name} could not start: ${streamed.exit.error}`,
        );
      }
      if (isAdmissionRefusal(streamed.exit.code, streamed.admissionLines)) {
        return stop(
          'infrastructure',
          `the admission helper refused or lost ${name} (exit ${streamed.exit.code})`,
        );
      }
      return null;
    };
    /** Stops unless the checkout and the pull request head are still the tested ones. */
    const verifyUnchanged = async () => {
      const again = await inspectCheckout(deps, root);
      if (again.kind === 'error') return stop('infrastructure', again.detail);
      if (!again.clean || again.head !== tested) {
        return stop(
          'tree-changed',
          'the checkout changed since the run began; nothing was posted',
        );
      }
      let live;
      try {
        live = readPullRequest(deps, options.pr);
      } catch (error) {
        return stop(
          'infrastructure',
          `cannot read pull request #${options.pr}: ${errorMessage(error)}`,
        );
      }
      if (live.state !== 'OPEN') {
        return stop(
          'precondition',
          `pull request #${options.pr} is ${live.state} now, not OPEN`,
        );
      }
      if (live.headRefOid !== tested) {
        return stop(
          'head-moved',
          `the pull request head moved to ${live.headRefOid}; nothing was posted`,
        );
      }
      // A signal that arrived while the checks above ran must not post.
      return stopIfInterrupted();
    };
    // The lock wait can last for hours, so a head that moved meanwhile is
    // found now, before a whole `ci:act` run is spent on it.
    const staleAfterLock = stopIfInterrupted() ?? (await verifyUnchanged());
    if (staleAfterLock !== null) return staleAfterLock;
    const ci = await runStreamed(['pnpm', 'run', 'ci:act'], false);
    // A command that this helper stopped on a signal gave no result.
    const ciRefusal = refusalOf('pnpm run ci:act', ci) ?? stopIfInterrupted();
    if (ciRefusal !== null) return ciRefusal;
    // A result is kept in the report even when a check below then refuses
    // the run, so the operator sees what the command said; it is never posted.
    report.statuses.push({
      context: LOCAL_CI_CONTEXT,
      state: ci.exit.code === 0 ? 'success' : 'failure',
      exitCode: ci.exit.code,
      description: buildStatusDescription(actVersion, ci.durationMs),
    });
    const ciStop = await verifyUnchanged();
    if (ciStop !== null) return ciStop;
    const doctor = await runStreamed(['pnpm', 'run', 'doctor:github'], true);
    const doctorRefusal =
      refusalOf('pnpm run doctor:github', doctor) ?? stopIfInterrupted();
    if (doctorRefusal !== null) return doctorRefusal;
    report.statuses.push({
      context: LOCAL_DOCTOR_CONTEXT,
      state:
        doctor.exit.code === 0 && !doctor.doctorSkipped ? 'success' : 'failure',
      exitCode: doctor.exit.code,
      description: buildStatusDescription(actVersion, doctor.durationMs),
    });
    const doctorStop = await verifyUnchanged();
    if (doctorStop !== null) return doctorStop;
    if (options.apply) {
      for (const status of report.statuses) {
        try {
          deps.gh([
            'api',
            '--method',
            'POST',
            `repos/{owner}/{repo}/statuses/${tested}`,
            '-f',
            `state=${status.state}`,
            '-f',
            `context=${status.context}`,
            '-f',
            `description=${status.description}`,
          ]);
          report.posted.push(status.context);
        } catch (error) {
          report.notPosted.push(status.context);
          deps.stderr(
            `local-ci-status: posting ${status.context} failed: ${errorMessage(error)}\n`,
          );
        }
      }
      if (report.notPosted.length > 0) {
        return stop(
          'post-failed',
          `not posted: ${report.notPosted.join(', ')}; run again on the same head`,
        );
      }
    }
    const failed = report.statuses.some((status) => status.state === 'failure');
    return { exitCode: failed ? 1 : 0, report };
  } finally {
    deps.signals.off('SIGINT', onSigint);
    deps.signals.off('SIGTERM', onSigterm);
    lock.release();
  }
}
function printHelp() {
  process.stdout.write(`Usage:
  node scripts/local-ci-status.mjs --pr <number> [--apply] [--lock-wait <minutes>]
  node scripts/local-ci-status.mjs --help

Repository-local helper (#5650): runs \`pnpm run ci:act\` and \`pnpm run
doctor:github\` on a clean checkout of one pull request's head, under a host lock
and the host's validation slot, and with --apply posts the commit statuses
local/ci and local/idd-doctor on the tested commit. It refuses unless the pull
request is open, comes from this repository, and the checkout is clean and at
the pull request head, on Linux with Docker, act, flock, and an authenticated gh.
Output of both commands goes to stderr; stdout is one JSON object with "pr",
"tested", "mode", "reason", "detail", "statuses", "posted", and "notPosted".

Exit status: 0 when both commands passed and, with --apply, both statuses were
posted; 1 when either command failed or a status could not be posted
("post-failed"); 2 for invalid arguments or a refusal that posts nothing, with
"reason" precondition, infrastructure, lock-timeout, tree-changed, or head-moved.
A refusal after a command finished still lists that command's result in
"statuses"; it is never posted.

Options:
  --pr <number>           the pull request to test (required)
  --apply                 post the statuses; without it nothing is posted
  --lock-wait <minutes>   minutes to wait for the host lock (default ${DEFAULT_LOCK_WAIT_MINUTES}; fractions allowed)
  -h, --help              show this help
`);
}
function parseLockWaitMs(raw) {
  if (raw === undefined) return DEFAULT_LOCK_WAIT_MINUTES * 60_000;
  const minutes = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(minutes) || minutes <= 0) {
    throw markCliUsageError(
      new Error('invalid value for argument: --lock-wait'),
    );
  }
  return Math.round(minutes * 60_000);
}
/** The parsed options, or `'help'`; throws a usage error for a bad argument. */
export function parseLocalCiOptions(argv) {
  const { values, help } = parseCliArgs(argv, LOCAL_CI_STATUS_FLAG_SPEC);
  if (help) return 'help';
  return {
    pr: parseCanonicalIntegerOrThrow(values.pr, '--pr'),
    apply: values.apply === true,
    lockWaitMs: parseLockWaitMs(values['lock-wait']),
  };
}
async function runCli() {
  let options;
  try {
    options = parseLocalCiOptions(process.argv.slice(2));
  } catch (error) {
    // Exit 1 means that a command failed, and nothing ran here, so a bad
    // argument is exit 2 like every other refusal.
    const message = errorMessage(error);
    process.stderr.write(`local-ci-status: ${message}\n`);
    return { exitCode: 2, kind: 'usage', message };
  }
  if (options === 'help') {
    printHelp();
    return 0;
  }
  const outcome = await runLocalCiStatus(options, defaultDependencies());
  process.stdout.write(`${JSON.stringify(outcome.report, null, 2)}\n`);
  return outcome.exitCode;
}
if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    void runHelperCli('local-ci-status', runCli);
  } else {
    void Promise.resolve(runCli()).then(applyHelperCliOutcomeWhenDisabled);
  }
}
