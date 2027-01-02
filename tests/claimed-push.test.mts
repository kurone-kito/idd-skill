import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { auditAuthoredIssue } from '../src/scripts/audit-authored-issue.mts';
import type {
  BaseTextRead,
  ClaimedPushDeps,
  ClaimedPushInput,
  ClaimedPushReport,
  ClaimedPushScopeAssessment,
  ClaimedPushStepId,
  CommandRequest,
  CommandResult,
  GateCommandRead,
  PolicyRead,
} from '../src/scripts/claimed-push.mts';
import {
  gateSpawn,
  makeBaseTextReader,
  PLAN_COMMENTS_FILTER,
  parseArgs,
  readEffectiveGateCommand,
  readPrimaryPolicy,
  runClaimedPush,
  runCli,
  runGate,
  runProductionCommand,
} from '../src/scripts/claimed-push.mts';
import { parseCandidateFiles } from '../src/scripts/discover-shared-file-overlap.mts';
import { findExecutableOnPath } from '../src/scripts/idd-local-admission.mts';
import {
  fixtureEnv,
  pinLoadControlOff,
  stubExecutable,
} from './test-utils.mts';

// Every nextAction below is copied from the acceptance table of issue 4375,
// not imported from the helper, so a drifted constant cannot pass by
// agreeing with itself.
const BRANCH = 'issue/4375-feat-push-add-helper';
const NEXT = {
  staleClaim: 'stop and re-read the claim',
  gateStalled:
    'the gate printed nothing for the stall window and its process tree was ended: do not rerun blindly; report the last output line named above and stop',
  originLocal:
    'the origin or a push URL is a local path, so the gate did not run: set it to the GitHub remote with git remote set-url origin <github-url> (and git remote set-url --push for a push URL), in the claimed checkout, then rerun the helper; do not push by hand',
  helperInstallation: 'check the helper installation, then rerun',
  stopAndReport: 'stop and report',
  runFromWorktree: 'run the helper from the claimed worktree',
  switchBranch: 'switch the worktree to the claimed branch',
  commitThenRerun: 'stage and commit, then rerun',
  fixThenRerun: 'fix the failure, commit, and rerun',
  configureGate: 'configure the command or run the written gate by hand',
  commitOrDiscard: 'commit or discard what the gate changed, then rerun',
  rerunForHead: 'rerun the helper so the gate sees the new HEAD',
  pushRejected: `read git's message, fetch and inspect origin/${BRANCH}, never force`,
  pushUnknown: 'read the remote branch before any new push, no retry',
  readGitError: 'read the git error in the worktree and fix it, then rerun',
  planRepair:
    'if your B2 plan comment already exists on the issue, rerun with --plan-comment set to its URL; otherwise go back to B2 (Create and refine plan) in idd-work.instructions.md (Lite: lite/idd-work-lite.instructions.md), post the plan as an issue comment, then rerun with its URL; if B3 had already started, disclose the late plan on the issue, name the skipped checkpoint, post the plan with a note that it is late, and run C1 on the completed diff before rerunning',
} as const;

// The admission next actions state issue 4525's exit-75/exit-2 rows, issue
// 5117's exit-69 row, and issue 5156's exit-3 row; they are written out here
// for the same reason.
const ADMISSION_NEXT = {
  unavailable:
    'if the stderr above has a line exactly equal to "local-admission: pueue daemon is not accepting commands", the gate did not start: report it, and do not rerun the helper or push by hand; otherwise the gate itself exited 69: fix the failure, commit, and rerun',
  expired:
    'if the stderr above has a "local-admission: expired" line (a helper error envelope JSON line can follow it), the gate did not start: report it, and do not rerun the helper or push by hand; otherwise the gate itself exited 75: fix the failure, commit, and rerun',
  refused:
    'if the stderr above has a "local-admission:" line that ends with "command not started" (admission refused before the gate started) or says the lock stays held until the command exits (the gate started and could not be stopped), stop and report without changing the repository policy, and do not rerun; otherwise the gate itself exited 2: fix the failure, commit, and rerun',
  outcomeUnknown:
    'if the stderr above has a line that contains "local-admission: pueue task outcome unknown" or "local-admission: pueue error:", the gate may already have run: report it, check the state of the pueue task that line names by id or label (if it names either), and do not rerun the helper or push by hand; otherwise the gate itself exited 3: fix the failure, commit, and rerun',
} as const;

// The scope step's next actions are copied from items 4(c) and 6 of issue
// 4480 for the same reason.
const SCOPE_NEXT = {
  overrun:
    'stop without pushing: the effort evidence cannot support a numerical advisory, so follow the Scope overrun rule in idd-work.instructions.md',
  assessmentChanged:
    'rerun the dry-run, reconcile the report, and retry with its assessment SHA-256',
  staleBase: (base: string): string =>
    `run node scripts/clone-lock.mjs --exec --agent-id <your agent id> -- git fetch origin +refs/heads/${base}:refs/remotes/origin/${base} (see docs/idd-helper-scripts.md, "Clone-scoped lock"), then rerun the helper once; if the base is still stale, stop, report both SHAs, and do not push`,
} as const;

const ISSUE = 4375;
const CLAIM_ID = 'claim-id-4375';
const AGENT_ID = 'codex-12345678';
const NONCE = 'nonce-4375';
const ROOT = resolve(tmpdir(), 'claimed-push-fake-root');
const PRIMARY = join(ROOT, 'idd-skill');
const WORKTREE = join(ROOT, 'idd-skill.issue-4375-feat-push-add-helper');
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const BASE = 'main';
const BASE_SHA = 'd'.repeat(40);
const STALE_SHA = 'f'.repeat(40);
const BRANCH_POINT = 'e'.repeat(40);
const ISSUE_TITLE = 'feat(push): add the claimed-push helper';
const STEP_IDS: ClaimedPushStepId[] = [
  'assert',
  'location',
  'scope',
  'plan',
  'gate',
  'reassert',
  'push',
];
const AUDIT_SCRIPT = 'audit-authored-issue.mjs';
const EFFORT_FINDING = 'effort-candidate-file-limit';

const K = {
  toplevel: 'git rev-parse --show-toplevel',
  assert: 'assert',
  worktrees: 'git worktree list --porcelain -z',
  origin: 'git remote get-url origin',
  current: 'git branch --show-current',
  issueView: `gh issue view ${ISSUE} --json title,body`,
  repoView: 'gh repo view --json defaultBranchRef --jq .defaultBranchRef.name',
  lsRemote: `git ls-remote --heads origin ${BASE}`,
  branchLsRemote: `git ls-remote --heads origin ${BRANCH}`,
  planComments: `gh api --paginate --jq ${PLAN_COMMENTS_FILTER} repos/{owner}/{repo}/issues/${ISSUE}/comments?per_page=100`,
  tracking: `git rev-parse --verify --quiet refs/remotes/origin/${BASE}`,
  mergeBase: `git merge-base refs/remotes/origin/${BASE} HEAD`,
  diff: `git diff --no-renames --name-only -z ${BRANCH_POINT}`,
  untracked: 'git ls-files --others --exclude-standard -z',
  audit: 'audit',
  status:
    'git status --porcelain --untracked-files=all --ignore-submodules=none',
  head: 'git rev-parse HEAD',
  tip: `git rev-parse --verify refs/heads/${BRANCH}`,
  upstream: `git rev-parse --abbrev-ref --symbolic-full-name ${BRANCH}@{upstream}`,
  pushNew: `git push -u origin ${BRANCH}`,
  pushKnown: `git push origin ${BRANCH}`,
  gate: 'gate',
} as const;

/** The scope calls of a passing run, in order. */
const SCOPE_CALLS = [
  K.issueView,
  K.repoView,
  K.lsRemote,
  K.tracking,
  K.mergeBase,
  K.diff,
  K.untracked,
  K.audit,
  K.audit,
];

type Responses =
  | CommandResult
  | CommandResult[]
  | ((request: CommandRequest) => CommandResult);

function result(
  status: number | null,
  stdout = '',
  stderr = '',
  extra: Partial<CommandResult> = {},
): CommandResult {
  return { status, signal: null, stdout, stderr, ...extra };
}

const KILLED = result(null, '', '', { signal: 'SIGKILL' });
const CANNOT_START = result(null, '', '', { error: 'spawn ENOENT' });

/** The claim assert's output; a `logins` of null leaves the trusted list out. */
function claimJson(
  branch = BRANCH,
  logins: string[] | null = ['kurone-kito'],
): string {
  return JSON.stringify({
    active_claim: { branch },
    ...(logins === null ? {} : { policy: { trusted_marker_logins: logins } }),
  });
}

function worktreeList(primary = PRIMARY, worktree = WORKTREE): string {
  return [
    `worktree ${primary}`,
    `HEAD ${HEAD}`,
    'branch refs/heads/main',
    '',
    `worktree ${worktree}`,
    `HEAD ${HEAD}`,
    `branch refs/heads/${BRANCH}`,
    '',
    '',
  ].join('\0');
}

/** An issue body within the M limit, with headings after its first line. */
function issueBody(candidates: readonly string[], extra = ''): string {
  return [
    '## Background',
    '',
    'The helper pushes a claimed branch.',
    '',
    '## Candidate files',
    '',
    ...candidates.map((path) => `- \`${path}\``),
    '',
    ...(extra === '' ? [] : [extra, '']),
    '<!-- idd-skill-effort: M -->',
    '',
  ].join('\n');
}

const DEFAULT_BODY = issueBody([
  'src/scripts/claimed-push.mts',
  'tests/claimed-push.test.mts',
]);

function issueJson(body = DEFAULT_BODY, title = ISSUE_TITLE): string {
  return JSON.stringify({ title, body });
}

/** `count` distinct canonical paths, none of which shares a key. */
function manyPaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `src/scripts/p${index}.mts`,
  );
}

function nulList(paths: readonly string[]): string {
  return paths.map((path) => `${path}\0`).join('');
}

/** A canned audit report holding one effort-candidate-file-limit finding. */
function auditResult(
  outcome: 'pass' | 'fail',
  detail = outcome === 'pass'
    ? 'effort M with 2 candidate file(s) is within the limit of 8'
    : 'effort M with 9 candidate files exceeds the limit of 8',
  status = outcome === 'pass' ? 0 : 1,
  visibleLineAgreement: 'pass' | 'fail' | 'unavailable' = 'pass',
): CommandResult {
  return result(
    status,
    `${JSON.stringify({
      shape: 'child',
      markerPrefix: 'idd-skill',
      passed: status === 0,
      findings: [
        { id: EFFORT_FINDING, name: 'limit', result: outcome, detail },
        {
          id: 'effort-visible-line-agreement',
          name: 'visible effort line',
          result: visibleLineAgreement,
          detail: 'visible line agrees with the marker',
        },
      ],
    })}\n`,
  );
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

/** The real audit, run in this process on the request's stdin. */
function realAudit(request: CommandRequest): CommandResult {
  assert.ok(request.kind === 'helper' && request.stdin !== undefined);
  const report = auditAuthoredIssue(request.stdin, {
    shape: 'child',
    markerPrefix: argValue(request.args, '--marker-prefix'),
    title: argValue(request.args, '--title'),
  });
  return result(report.passed ? 0 : 1, `${JSON.stringify(report)}\n`);
}

function defaultWorld(): Record<string, Responses> {
  return {
    [K.toplevel]: result(0, `${WORKTREE}\n`),
    [K.assert]: result(0, claimJson()),
    [K.worktrees]: result(0, worktreeList()),
    [K.origin]: result(0, 'git@github.com:kurone-kito/idd-skill.git\n'),
    [K.current]: result(0, `${BRANCH}\n`),
    [K.issueView]: result(0, issueJson()),
    [K.repoView]: result(0, `${BASE}\n`),
    [K.lsRemote]: result(0, `${BASE_SHA}\trefs/heads/${BASE}\n`),
    [K.branchLsRemote]: result(0, `${HEAD}\trefs/heads/${BRANCH}\n`),
    [K.tracking]: result(0, `${BASE_SHA}\n`),
    [K.mergeBase]: result(0, `${BRANCH_POINT}\n`),
    [K.diff]: result(
      0,
      nulList(['src/scripts/claimed-push.mts', 'tests/claimed-push.test.mts']),
    ),
    [K.untracked]: result(0, ''),
    [K.audit]: auditResult('pass'),
    [K.status]: result(0, ''),
    [K.head]: result(0, `${HEAD}\n`),
    [K.tip]: result(0, `${HEAD}\n`),
    [K.gate]: result(0),
    [K.upstream]: result(128, '', 'fatal: no upstream configured'),
    [K.pushNew]: result(0, '', 'To github.com:kurone-kito/idd-skill.git\n'),
    [K.pushKnown]: result(0, '', 'To github.com:kurone-kito/idd-skill.git\n'),
  };
}

function keyOf(request: CommandRequest): string {
  if (request.kind === 'gate') return K.gate;
  if (request.kind === 'helper') {
    return request.script === AUDIT_SCRIPT ? K.audit : K.assert;
  }
  return `${request.kind} ${request.args.join(' ')}`;
}

interface Scenario {
  world?: Record<string, Responses>;
  known?: string[];
  gate?: GateCommandRead;
  input?: Partial<ClaimedPushInput>;
  policy?: PolicyRead;
  /** Files at the branch point; a path not listed is absent there. */
  baseFiles?: Record<string, BaseTextRead>;
  parseCandidates?: (body: string) => string[];
  /** The platform that routes the gate; `linux` (admitted) by default. */
  platform?: NodeJS.Platform;
}

interface Run {
  report: ClaimedPushReport;
  calls: CommandRequest[];
  count: (key: string) => number;
}

interface Harness {
  deps: ClaimedPushDeps;
  calls: CommandRequest[];
  count: (key: string) => number;
  /** The live response table; a test may replace an entry between runs. */
  world: Record<string, Responses>;
}

function harness(scenario: Scenario = {}): Harness {
  const world = { ...defaultWorld(), ...scenario.world };
  const known = new Set(scenario.known ?? [PRIMARY, WORKTREE]);
  const seen = new Map<string, number>();
  const calls: CommandRequest[] = [];
  const deps: ClaimedPushDeps = {
    run: (request) => {
      calls.push(request);
      const key = keyOf(request);
      const entry = world[key];
      assert.ok(entry, `unexpected command: ${key}`);
      if (typeof entry === 'function') {
        return entry(request);
      }
      const list = Array.isArray(entry) ? entry : [entry];
      const index = seen.get(key) ?? 0;
      seen.set(key, index + 1);
      return list[Math.min(index, list.length - 1)] as CommandResult;
    },
    platform: scenario.platform ?? 'linux',
    realpath: (path) => (known.has(path) ? path : null),
    readGateCommand: () =>
      scenario.gate ?? {
        ok: true,
        command: 'pnpm run check',
        source: 'pre-push-validate',
      },
    readPolicy: () => scenario.policy ?? { ok: true, policy: null },
    readBaseText: (_worktree, branchPoint, path) => {
      assert.equal(branchPoint, BRANCH_POINT);
      return scenario.baseFiles?.[path] ?? { status: 'absent' };
    },
    parseCandidates: scenario.parseCandidates ?? parseCandidateFiles,
  };
  return {
    deps,
    calls,
    count: (key) => calls.filter((call) => keyOf(call) === key).length,
    world,
  };
}

function run(scenario: Scenario = {}): Run {
  const { deps, calls, count } = harness(scenario);
  const input: ClaimedPushInput = {
    issue: ISSUE,
    claimId: CLAIM_ID,
    agentId: AGENT_ID,
    nonce: NONCE,
    apply: true,
    cwd: WORKTREE,
    ...scenario.input,
  };
  const report = runClaimedPush(input, deps);
  assertReportInvariants(report);
  return { report, calls, count };
}

function stepOf(run_: Run, id: ClaimedPushStepId) {
  const step = run_.report.steps.find((candidate) => candidate.id === id);
  assert.ok(step, `the report has a ${id} step`);
  return step;
}

/** The stdin of each audit run, in order. */
function auditInputs(run_: Run): string[] {
  return run_.calls.flatMap((call) =>
    call.kind === 'helper' && call.script === AUDIT_SCRIPT
      ? [call.stdin ?? '']
      : [],
  );
}

function assertReportInvariants(report: ClaimedPushReport): void {
  assert.deepEqual(
    report.steps.map((step) => step.id),
    STEP_IDS,
  );
  for (const step of report.steps) {
    assert.ok(step.reason.length > 0, `${step.id} has a reason`);
    if (step.status === 'passed') {
      assert.equal(
        step.exitStatus,
        0,
        `${step.id} passed without exit status 0`,
      );
    }
    if (step.status === 'failed') {
      assert.ok(
        typeof step.nextAction === 'string' && step.nextAction.length > 0,
        `${step.id} failed without a nextAction`,
      );
    }
  }
  const failedIndex = report.steps.findIndex(
    (step) => step.status === 'failed',
  );
  if (failedIndex >= 0) {
    for (const step of report.steps.slice(0, failedIndex)) {
      assert.equal(step.status, 'passed');
    }
    for (const step of report.steps.slice(failedIndex + 1)) {
      assert.equal(step.status, 'skipped');
    }
  }
}

function assertRefused(
  run_: Run,
  id: ClaimedPushStepId,
  nextAction: string,
  options: { exitStatus?: number | null; pushed?: boolean | null } = {},
): void {
  const step = run_.report.steps.find((candidate) => candidate.id === id);
  assert.equal(step?.status, 'failed');
  assert.equal(step?.nextAction, nextAction);
  if ('exitStatus' in options) {
    assert.equal(step?.exitStatus, options.exitStatus);
  }
  assert.equal(
    run_.report.pushed,
    'pushed' in options ? options.pushed : false,
  );
  assert.equal(run_.report.pushedSha, undefined);
  if (id === 'assert' || id === 'location' || id === 'scope' || id === 'plan') {
    assert.equal(run_.count(K.gate), 0, 'the gate must not run');
  }
  if (id !== 'push') {
    noPush(run_);
  }
}

function noPush(run_: Run): void {
  assert.equal(run_.count(K.pushNew), 0);
  assert.equal(run_.count(K.pushKnown), 0);
}

// ---- Acceptance table rows -------------------------------------------------

test('a first assert that exits non-zero refuses before the gate and the push', () => {
  const r = run({
    world: {
      [K.assert]: result(
        1,
        claimJson(),
        'resume-claim-routing --assert: state=disputed\nsecond line',
      ),
    },
  });
  assertRefused(r, 'assert', NEXT.staleClaim, { exitStatus: 1 });
  assert.match(
    r.report.steps[0]?.reason ?? '',
    /exited 1: resume-claim-routing --assert: state=disputed/u,
  );
  assert.doesNotMatch(r.report.steps[0]?.reason ?? '', /second line/u);
  assert.equal(r.count(K.gate), 0);
  assert.equal(r.count(K.worktrees), 0);
  noPush(r);
});

test('an assert that cannot start refuses with the installation next action', () => {
  const r = run({ world: { [K.assert]: CANNOT_START } });
  assertRefused(r, 'assert', NEXT.helperInstallation, { exitStatus: null });
  assert.match(
    r.report.steps[0]?.reason ?? '',
    /could not start: spawn ENOENT/u,
  );
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('an assert killed by a signal refuses as a lost claim', () => {
  const r = run({ world: { [K.assert]: KILLED } });
  assertRefused(r, 'assert', NEXT.staleClaim, { exitStatus: null });
  assert.match(r.report.steps[0]?.reason ?? '', /SIGKILL/u);
  noPush(r);
});

test('an assert that exits 0 without a claimed branch refuses', () => {
  for (const stdout of [
    '',
    'not json',
    '{}',
    '{"active_claim":{"branch":""}}',
  ]) {
    const r = run({ world: { [K.assert]: result(0, stdout) } });
    assertRefused(r, 'assert', NEXT.staleClaim, { exitStatus: 0 });
    noPush(r);
  }
});

test('an unresolvable worktree refuses before the assert', () => {
  const r = run({
    world: { [K.toplevel]: result(128, '', 'fatal: not a git repository') },
  });
  assertRefused(r, 'assert', NEXT.runFromWorktree, { exitStatus: 128 });
  assert.equal(r.count(K.assert), 0);
  noPush(r);
});

test('the worktree path keeps trailing whitespace and loses only the line break', () => {
  const spaced = `${WORKTREE} `;
  for (const terminator of ['\n', '\r\n']) {
    const r = run({
      world: { [K.toplevel]: result(0, `${spaced}${terminator}`) },
      input: { apply: false },
    });
    const call = r.calls.find((candidate) => candidate.kind === 'helper');
    assert.ok(call && call.kind === 'helper');
    assert.equal(call.cwd, spaced);
    assert.equal(call.args[call.args.length - 1], spaced);
    assert.equal(r.report.worktree, spaced);
  }
});

test('a claimed branch outside issue/<n>- refuses before any path is computed', () => {
  for (const branch of ['main', 'issue/4376-other-issue', 'issue/4375']) {
    const r = run({ world: { [K.assert]: result(0, claimJson(branch)) } });
    assertRefused(r, 'location', NEXT.stopAndReport, { exitStatus: 0 });
    assert.equal(r.count(K.worktrees), 0, branch);
    assert.equal(r.count(K.gate), 0);
    noPush(r);
  }
});

test('an empty worktree path from git refuses at the assert step', () => {
  const r = run({ world: { [K.toplevel]: result(0, '\n') } });
  assertRefused(r, 'assert', NEXT.runFromWorktree, { exitStatus: 0 });
  assert.equal(r.count(K.assert), 0);
  noPush(r);
});

test('a worktree that is not the sibling path of the claimed branch refuses', () => {
  const elsewhere = join(ROOT, 'somewhere-else');
  const r = run({
    world: { [K.toplevel]: result(0, `${elsewhere}\n`) },
    known: [PRIMARY, WORKTREE, elsewhere],
  });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: 0 });
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('an expected sibling path that cannot be resolved refuses', () => {
  const r = run({ known: [PRIMARY] });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: undefined });
  assert.match(
    r.report.steps[1]?.reason ?? '',
    /does not exist or cannot be resolved/u,
  );
  noPush(r);
});

test('a worktree path that cannot be resolved refuses', () => {
  const other = join(ROOT, 'unresolvable');
  const r = run({
    world: { [K.toplevel]: result(0, `${other}\n`) },
    known: [PRIMARY, WORKTREE],
  });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: undefined });
  noPush(r);
});

test('a primary checkout that git does not list first refuses', () => {
  const r = run({ world: { [K.worktrees]: result(0, '') } });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: 0 });
  const failed = run({
    world: { [K.worktrees]: result(128, '', 'fatal: nope') },
  });
  assertRefused(failed, 'location', NEXT.runFromWorktree, { exitStatus: 128 });
});

test('a current branch that differs from the claimed branch refuses', () => {
  const r = run({ world: { [K.current]: result(0, 'issue/4375-another\n') } });
  assertRefused(r, 'location', NEXT.switchBranch, { exitStatus: 0 });
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('a detached HEAD refuses', () => {
  const r = run({ world: { [K.current]: result(0, '\n') } });
  assertRefused(r, 'location', NEXT.switchBranch, { exitStatus: 0 });
  assert.match(r.report.steps[1]?.reason ?? '', /detached/u);
  noPush(r);
  const failed = run({ world: { [K.current]: result(128, '', 'fatal') } });
  assertRefused(failed, 'location', NEXT.switchBranch, { exitStatus: 128 });
});

test('a dirty working tree refuses before the gate runs', () => {
  const r = run({
    world: { [K.status]: result(0, ' M src/file.mts\n?? new.txt\n') },
  });
  assertRefused(r, 'gate', NEXT.commitThenRerun, { exitStatus: 0 });
  assert.match(r.report.steps[4]?.reason ?? '', / M src\/file\.mts/u);
  assert.match(r.report.steps[4]?.reason ?? '', /\?\? new\.txt/u);
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('a status read that fails refuses instead of reading as clean', () => {
  const r = run({
    world: { [K.status]: result(128, '', 'fatal: index.lock exists') },
  });
  assertRefused(r, 'gate', NEXT.readGitError, { exitStatus: 128 });
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('a long dirty-tree listing is capped', () => {
  const lines = Array.from(
    { length: 30 },
    (_, index) => ` M file-${index}.txt`,
  );
  const r = run({ world: { [K.status]: result(0, `${lines.join('\n')}\n`) } });
  assertRefused(r, 'gate', NEXT.commitThenRerun, { exitStatus: 0 });
  const reason = r.report.steps[4]?.reason ?? '';
  assert.match(reason, /file-19\.txt/u);
  assert.doesNotMatch(reason, /file-20\.txt/u);
  assert.match(reason, /and 10 more/u);
});

test('a gate that exits non-zero refuses without a second assert or a push', () => {
  const r = run({ world: { [K.gate]: result(1) } });
  assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: 1 });
  assert.equal(r.count(K.assert), 1);
  noPush(r);
});

// #5413: the stall watchdog's result reaches the gate step as a stall, with its
// own next action and no exit status, and never as a generic no-start.
test('a stalled gate refuses with the stall next action and no exit status (#5413)', () => {
  const r = run({
    world: {
      [K.gate]: {
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
        stalled: true,
        error:
          'pre-push gate printed nothing within the stall window and its process tree was ended; last output at 2026-11-30T00:00:00.000Z: stuck',
      },
    },
  });
  assertRefused(r, 'gate', NEXT.gateStalled, { exitStatus: null });
  assert.equal(r.count(K.assert), 1, 'no second assert');
  noPush(r);
});

test('a local-path origin refuses the gate with the origin fix as its next action (#5413)', () => {
  const r = run({
    world: {
      [K.gate]: {
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
        originRefused: true,
        error: 'origin URL "/srv/repos/mirror.git" is a local path',
      },
    },
  });
  assertRefused(r, 'gate', NEXT.originLocal, { exitStatus: null });
  noPush(r);
});

// ---- Gate admission (issue 4525) --------------------------------------------

/** A gate string with quotes, `&&`, and `$`, passed on byte for byte. */
const TRICKY_GATE = `printf '%s|' "it's" 'a&&b' "$PROBE_4525" > out.txt && printf '%s' "\${IDD_LOCAL_ADMISSION-unset}" >> out.txt`;

test('on POSIX the gate request alone asks for admission, with the command unchanged', () => {
  const r = run({
    gate: { ok: true, command: TRICKY_GATE, source: 'pre-push-validate' },
  });
  assert.equal(r.report.pushed, true);
  const gates = r.calls.filter((call) => call.kind === 'gate');
  assert.deepEqual(gates, [
    { kind: 'gate', command: TRICKY_GATE, cwd: WORKTREE, admission: true },
  ]);
  for (const call of r.calls) {
    if (call.kind === 'gate') continue;
    if (call.kind === 'helper') {
      assert.notEqual(call.script, 'idd-local-admission.mjs');
    }
    assert.equal(
      call.args.some((arg) => arg.includes('idd-local-admission')),
      false,
      `${keyOf(call)} must not run through admission`,
    );
  }
  // The claim asserts, the scope reads and audits, and the push all ran.
  assert.equal(r.count(K.assert), 2);
  assert.equal(r.count(K.issueView), 1);
  assert.equal(r.count(K.audit), 2);
  assert.equal(r.count(K.pushNew), 1);
});

test('on win32 the gate request runs without admission, as before', () => {
  const r = run({ platform: 'win32' });
  assert.equal(r.report.pushed, true);
  const gate = r.calls.find((call) => call.kind === 'gate');
  assert.deepEqual(gate, {
    kind: 'gate',
    command: 'pnpm run check',
    cwd: WORKTREE,
    admission: false,
  });
  assert.equal(
    stepOf(r, 'gate').reason,
    'commands.pre-push-validate exited 0 and left the working tree clean',
  );
});

test('an admitted gate that exits 0 after admission notices passes after the clean-tree check', () => {
  const notices = [
    'local-admission: waiting for the validation slot\n',
    'local-admission: flock is not available on this host; running the command without admission\n',
  ];
  for (const stderr of notices) {
    const r = run({ world: { [K.gate]: result(0, '', stderr) } });
    const gate = stepOf(r, 'gate');
    assert.equal(gate.status, 'passed');
    assert.equal(gate.exitStatus, 0);
    assert.equal(
      gate.reason,
      'commands.pre-push-validate through idd-local-admission exited 0 and left the working tree clean',
    );
    assert.equal(r.count(K.status), 2, 'the tree is checked before and after');
    assert.equal(r.report.pushed, true);
  }
  const dirty = run({
    world: {
      [K.gate]: result(0, '', notices[0]),
      [K.status]: [result(0, ''), result(0, ' M generated.mjs\n')],
    },
  });
  assertRefused(dirty, 'gate', NEXT.commitOrDiscard, { exitStatus: 0 });
});

test('an admitted gate that exits 69 distinguishes the daemon notice from a gate failure', () => {
  for (const stderr of [
    'local-admission: pueue daemon is not accepting commands\n',
    'local-admission: pueue daemon is not accepting commands; using the flock path\n',
    '',
    'the gate itself failed\n',
  ]) {
    const r = run({ world: { [K.gate]: result(69, '', stderr) } });
    assertRefused(r, 'gate', ADMISSION_NEXT.unavailable, { exitStatus: 69 });
    assert.match(
      stepOf(r, 'gate').reason,
      /through idd-local-admission exited 69/u,
    );
    assert.equal(r.count(K.assert), 1, 'no second assert');
    noPush(r);
  }
});

test('an admitted gate that exits 75 names the expiry line in its next action', () => {
  const r = run({ world: { [K.gate]: result(75) } });
  assertRefused(r, 'gate', ADMISSION_NEXT.expired, { exitStatus: 75 });
  assert.match(
    stepOf(r, 'gate').reason,
    /through idd-local-admission exited 75/u,
  );
  assert.equal(r.count(K.assert), 1, 'no second assert');
  noPush(r);
});

test('an admitted gate that exits 2 names the refusal lines in its next action', () => {
  const r = run({ world: { [K.gate]: result(2) } });
  assertRefused(r, 'gate', ADMISSION_NEXT.refused, { exitStatus: 2 });
  assert.equal(r.count(K.assert), 1, 'no second assert');
  noPush(r);
});

test('an admitted gate that exits 3 names the outcome-unknown lines in its next action', () => {
  const prefixes = [
    'local-admission: pueue task outcome unknown',
    'local-admission: pueue error:',
  ];
  // The helper does not read the gate's stderr (the next action is
  // conditional on it), so every variant gets the same action; the variants
  // record the lines an operator can meet.
  for (const stderr of [
    'local-admission: pueue task outcome unknown (task 7); command may have started\n',
    'local-admission: pueue task outcome unknown (label idd-skill-label); command may have started\n',
    // An unfinished gate line carries the notice at its end.
    'building 40%local-admission: pueue task outcome unknown (task 7); command may have started\n',
    'local-admission: pueue error: spawn pueue ENOENT\n',
    '',
    'the gate itself failed\n',
  ]) {
    const r = run({ world: { [K.gate]: result(3, '', stderr) } });
    assertRefused(r, 'gate', ADMISSION_NEXT.outcomeUnknown, { exitStatus: 3 });
    assert.match(
      stepOf(r, 'gate').reason,
      /through idd-local-admission exited 3/u,
    );
    // Issue 5156: the report's own next action names both prefixes and ends
    // with the rerun advice.
    const action = stepOf(r, 'gate').nextAction ?? '';
    for (const prefix of prefixes) {
      assert.ok(action.includes(prefix), `${prefix} is named`);
    }
    assert.ok(action.endsWith(NEXT.fixThenRerun), 'ends with the rerun advice');
    assert.equal(r.count(K.assert), 1, 'no second assert');
    noPush(r);
  }
});

test('an admitted gate exit outside 2, 3, 69 and 75 is a gate failure', () => {
  // 143 is 128 plus SIGTERM, what idd-local-admission returns after it
  // forwarded the signal to the admitted command.
  for (const status of [1, 74, 76, 126, 127, 143]) {
    const r = run({ world: { [K.gate]: result(status) } });
    assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: status });
  }
});

test('an admission child killed by a signal is a gate failure with no exit status', () => {
  const r = run({
    world: { [K.gate]: result(null, '', '', { signal: 'SIGTERM' }) },
  });
  assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: null });
  assert.match(stepOf(r, 'gate').reason, /killed by signal SIGTERM/u);
});

test('on win32 exits 69, 75, 2 and 3 keep the gate-failure next action', () => {
  for (const status of [69, 75, 2, 3]) {
    const r = run({ platform: 'win32', world: { [K.gate]: result(status) } });
    assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: status });
    assert.equal(
      stepOf(r, 'gate').reason,
      `commands.pre-push-validate exited ${status}`,
    );
  }
});

test('a gate killed by a signal refuses with no exit status', () => {
  const r = run({ world: { [K.gate]: KILLED } });
  assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: null });
  assert.match(r.report.steps[4]?.reason ?? '', /SIGKILL/u);
  noPush(r);
});

test('a buffer overflow that kills the gate keeps the error text', () => {
  const overflow = result(null, '', '', {
    signal: 'SIGTERM',
    error: 'spawnSync ENOBUFS',
  });
  const r = run({ world: { [K.gate]: overflow } });
  assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: null });
  assert.match(r.report.steps[4]?.reason ?? '', /SIGTERM.*ENOBUFS/u);
});

test('an admission child that cannot start refuses with the installation next action', () => {
  const missing = result(null, '', '', {
    error: '/payload/scripts/idd-local-admission.mjs does not exist',
  });
  for (const outcome of [CANNOT_START, missing]) {
    const r = run({ world: { [K.gate]: outcome } });
    assertRefused(r, 'gate', NEXT.helperInstallation, { exitStatus: null });
    assert.match(
      r.report.steps[4]?.reason ?? '',
      /through idd-local-admission could not start: /u,
    );
    noPush(r);
  }
});

test('on win32 a gate that cannot start keeps the configure next action', () => {
  const r = run({ platform: 'win32', world: { [K.gate]: CANNOT_START } });
  assertRefused(r, 'gate', NEXT.configureGate, { exitStatus: null });
  assert.match(
    r.report.steps[4]?.reason ?? '',
    /could not start: spawn ENOENT/u,
  );
  noPush(r);
});

test('a gate command that is not configured is never run', () => {
  const r = run({
    gate: { ok: false, reason: 'commands.pre-push-validate is not configured' },
  });
  assertRefused(r, 'gate', NEXT.configureGate, { exitStatus: undefined });
  assert.match(r.report.steps[4]?.reason ?? '', /not configured/u);
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('a working tree the gate dirtied refuses', () => {
  const r = run({
    world: { [K.status]: [result(0, ''), result(0, ' M generated.mjs\n')] },
  });
  assertRefused(r, 'gate', NEXT.commitOrDiscard, { exitStatus: 0 });
  assert.match(r.report.steps[4]?.reason ?? '', /generated\.mjs/u);
  assert.equal(r.count(K.gate), 1);
  noPush(r);
});

test('a second assert that exits non-zero refuses the push', () => {
  const r = run({
    world: {
      [K.assert]: [
        result(0, claimJson()),
        result(1, claimJson(), 'claim lost'),
      ],
    },
  });
  assertRefused(r, 'reassert', NEXT.staleClaim, { exitStatus: 1 });
  assert.equal(r.count(K.gate), 1);
  noPush(r);
});

test('a second assert that cannot start refuses with the installation action', () => {
  const r = run({
    world: { [K.assert]: [result(0, claimJson()), CANNOT_START] },
  });
  assertRefused(r, 'reassert', NEXT.helperInstallation, { exitStatus: null });
  noPush(r);
});

test('a HEAD that moved during the gate refuses the push', () => {
  const r = run({
    world: { [K.head]: [result(0, `${HEAD}\n`), result(0, `${OTHER_HEAD}\n`)] },
  });
  assertRefused(r, 'reassert', NEXT.rerunForHead, { exitStatus: 0 });
  assert.match(r.report.steps[5]?.reason ?? '', new RegExp(OTHER_HEAD, 'u'));
  noPush(r);
});

test('a branch tip that differs from the gated commit refuses the push', () => {
  const r = run({ world: { [K.tip]: result(0, `${OTHER_HEAD}\n`) } });
  assertRefused(r, 'reassert', NEXT.rerunForHead, { exitStatus: 0 });
  noPush(r);
});

test('a branch-tip read that fails refuses instead of comparing', () => {
  const r = run({ world: { [K.tip]: result(128, '', 'fatal: bad ref') } });
  assertRefused(r, 'reassert', NEXT.readGitError, { exitStatus: 128 });
  noPush(r);
});

test('a git read that ends without an exit status reports a null exit status', () => {
  const r = run({ world: { [K.status]: KILLED } });
  assertRefused(r, 'gate', NEXT.readGitError, { exitStatus: null });
  assert.match(r.report.steps[4]?.reason ?? '', /SIGKILL/u);
  assert.equal(r.count(K.gate), 0);
  const noStart = run({ world: { [K.toplevel]: CANNOT_START } });
  assertRefused(noStart, 'assert', NEXT.runFromWorktree, { exitStatus: null });
});

test('a status read that fails after the gate refuses', () => {
  const r = run({
    world: {
      [K.status]: [result(0, ''), result(128, '', 'fatal: index.lock')],
    },
  });
  assertRefused(r, 'gate', NEXT.readGitError, { exitStatus: 128 });
  assert.equal(r.count(K.gate), 1);
  noPush(r);
});

test('a 64-character object id is accepted as HEAD', () => {
  const sha256 = 'c'.repeat(64);
  const r = run({
    world: {
      [K.head]: result(0, `${sha256}\n`),
      [K.tip]: result(0, `${sha256}\n`),
    },
  });
  assert.equal(r.report.pushed, true);
  assert.equal(r.report.pushedSha, sha256);
});

test('an object id of the wrong length is not accepted as HEAD', () => {
  const r = run({ world: { [K.head]: result(0, `${'a'.repeat(41)}\n`) } });
  assertRefused(r, 'gate', NEXT.readGitError, { exitStatus: 0 });
  assert.equal(r.count(K.gate), 0);
});

test('a second assert that names another branch refuses the push', () => {
  const r = run({
    world: {
      [K.assert]: [
        result(0, claimJson()),
        result(0, claimJson('issue/4375-another-branch')),
      ],
    },
  });
  assertRefused(r, 'reassert', NEXT.staleClaim, { exitStatus: 0 });
  noPush(r);
});

test('an origin read that ends without an exit status refuses', () => {
  const r = run({ world: { [K.origin]: KILLED } });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: null });
  assert.match(r.report.steps[1]?.reason ?? '', /SIGKILL/u);
});

test('the path check runs before the current-branch check', () => {
  const elsewhere = join(ROOT, 'somewhere-else');
  const r = run({
    world: {
      [K.toplevel]: result(0, `${elsewhere}\n`),
      [K.current]: result(0, 'main\n'),
    },
    known: [PRIMARY, WORKTREE, elsewhere],
  });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: 0 });
  assert.equal(r.count(K.current), 0);
});

test('a HEAD read that fails refuses instead of comparing empty values', () => {
  const r = run({ world: { [K.head]: result(128, '', 'fatal: bad object') } });
  assertRefused(r, 'gate', NEXT.readGitError, { exitStatus: 128 });
  assert.equal(r.count(K.gate), 0);
  const malformed = run({ world: { [K.head]: result(0, 'not-a-sha\n') } });
  assertRefused(malformed, 'gate', NEXT.readGitError, { exitStatus: 0 });
  const second = run({
    world: { [K.head]: [result(0, `${HEAD}\n`), result(128, '', 'fatal')] },
  });
  assertRefused(second, 'reassert', NEXT.readGitError, { exitStatus: 128 });
  noPush(second);
});

test('a branch with no upstream is pushed once with -u and no force flag', () => {
  const r = run();
  assert.equal(r.report.mode, 'apply');
  assert.equal(r.report.pushed, true);
  assert.equal(r.report.pushedSha, HEAD);
  assert.equal(r.report.steps[1]?.exitStatus, 0);
  assert.match(r.report.pushMessage ?? '', /To github\.com/u);
  assert.deepEqual(
    r.report.steps.map((step) => step.status),
    ['passed', 'passed', 'passed', 'passed', 'passed', 'passed', 'passed'],
  );
  const pushes = r.calls.filter(
    (call) => call.kind === 'git' && call.args[0] === 'push',
  );
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0] && 'args' in pushes[0] ? pushes[0].args : [], [
    'push',
    '-u',
    'origin',
    BRANCH,
  ]);
  assert.equal(r.count(K.assert), 2);
  assert.equal(r.count(K.gate), 1);
  assert.deepEqual(r.calls.map(keyOf), [
    K.toplevel,
    K.assert,
    K.worktrees,
    K.origin,
    K.current,
    ...SCOPE_CALLS,
    K.branchLsRemote,
    K.status,
    K.head,
    K.gate,
    K.status,
    K.assert,
    K.head,
    K.tip,
    K.upstream,
    K.pushNew,
  ]);
});

test('a branch with an upstream is pushed once without -u', () => {
  const r = run({ world: { [K.upstream]: result(0, 'origin/main\n') } });
  assert.equal(r.report.pushed, true);
  assert.equal(r.count(K.pushKnown), 1);
  assert.equal(r.count(K.pushNew), 0);
  const push = r.calls.find(
    (call) => call.kind === 'git' && call.args[0] === 'push',
  );
  assert.deepEqual(push && 'args' in push ? push.args : [], [
    'push',
    'origin',
    BRANCH,
  ]);
});

test('no run ever passes a force flag', () => {
  const worlds: Record<string, Responses>[] = [
    {},
    { [K.upstream]: result(0, 'origin/main\n') },
  ];
  for (const world of worlds) {
    const r = run({ world });
    for (const call of r.calls) {
      if (call.kind === 'git' && call.args[0] === 'push') {
        assert.ok(
          call.args.every((arg) => !/^-f$|force/iu.test(arg)),
          call.args.join(' '),
        );
      }
    }
  }
});

test('a rejected push fails once, is not retried, and reports git message', () => {
  const r = run({
    world: {
      [K.pushNew]: result(
        1,
        '',
        '! [rejected] issue (non-fast-forward)\nerror: failed to push some refs',
      ),
    },
  });
  assertRefused(r, 'push', NEXT.pushRejected, { exitStatus: 1, pushed: false });
  assert.match(r.report.steps[6]?.reason ?? '', /non-fast-forward/u);
  assert.equal(r.count(K.pushNew), 1);
  assert.equal(r.count(K.pushKnown), 0);
});

test('a push killed by a signal leaves the outcome unknown', () => {
  const r = run({ world: { [K.pushNew]: KILLED } });
  assertRefused(r, 'push', NEXT.pushUnknown, {
    exitStatus: null,
    pushed: null,
  });
  assert.match(r.report.steps[6]?.reason ?? '', /SIGKILL/u);
  assert.equal(r.count(K.pushNew), 1);
});

test('a push that cannot start leaves the outcome unknown', () => {
  const r = run({ world: { [K.pushNew]: CANNOT_START } });
  assertRefused(r, 'push', NEXT.pushUnknown, {
    exitStatus: null,
    pushed: null,
  });
  assert.equal(r.count(K.pushNew), 1);
});

test('an upstream check that cannot run refuses before pushing', () => {
  const r = run({ world: { [K.upstream]: CANNOT_START } });
  assertRefused(r, 'push', NEXT.readGitError, {
    exitStatus: null,
    pushed: false,
  });
  noPush(r);
});

test('the clean-tree check passes --ignore-submodules=none on both calls', () => {
  const statusCalls = run().calls.filter(
    (call) => call.kind === 'git' && call.args[0] === 'status',
  );
  assert.equal(
    statusCalls.length,
    2,
    'one check before and one after the gate',
  );
  for (const call of statusCalls) {
    assert.ok(
      call.kind === 'git' && call.args.includes('--ignore-submodules=none'),
      'the status call must override diff.ignoreSubmodules and submodule.<name>.ignore',
    );
  }
});

test('a dry run checks the claim, the location, and the scope only', () => {
  const r = run({ input: { apply: false } });
  assert.equal(r.report.mode, 'dry-run');
  assert.equal(r.report.pushed, false);
  assert.deepEqual(
    r.report.steps.map((step) => step.status),
    ['passed', 'passed', 'passed', 'skipped', 'skipped', 'skipped', 'skipped'],
  );
  for (const step of r.report.steps.slice(3)) {
    assert.match(step.reason, /dry run/u);
  }
  assert.equal(r.count(K.gate), 0);
  assert.equal(r.count(K.status), 0);
  assert.equal(r.count(K.assert), 1);
  assert.equal(r.count(K.audit), 2);
  noPush(r);
});

test('a dry run still refuses on a failed assert or location', () => {
  const lost = run({
    input: { apply: false },
    world: { [K.assert]: result(1) },
  });
  assertRefused(lost, 'assert', NEXT.staleClaim, { exitStatus: 1 });
  const wrong = run({
    input: { apply: false },
    world: { [K.current]: result(0, 'main\n') },
  });
  assertRefused(wrong, 'location', NEXT.switchBranch, { exitStatus: 0 });
});

test('the assert receives the identity, the nonce only when given, and the worktree', () => {
  const withNonce = run();
  const assertCall = withNonce.calls.find((call) => call.kind === 'helper');
  assert.ok(assertCall && assertCall.kind === 'helper');
  assert.equal(assertCall.script, 'resume-claim-routing.mjs');
  assert.deepEqual(assertCall.args, [
    '--issue',
    String(ISSUE),
    '--assert',
    '--claim-id',
    CLAIM_ID,
    '--agent-id',
    AGENT_ID,
    '--nonce',
    NONCE,
    '--worktree',
    WORKTREE,
  ]);
  assert.equal(assertCall.cwd, WORKTREE);

  const without = run({ input: { nonce: null } });
  const call = without.calls.find((candidate) => candidate.kind === 'helper');
  assert.ok(call && call.kind === 'helper');
  assert.equal(call.args.includes('--nonce'), false);

  const gate = withNonce.calls.find((candidate) => candidate.kind === 'gate');
  assert.deepEqual(gate, {
    kind: 'gate',
    command: 'pnpm run check',
    cwd: WORKTREE,
    admission: true,
  });
});

// ---- Expected sibling path -------------------------------------------------

test('the repository name comes from the origin slug, not the primary basename', () => {
  const primary = join(ROOT, 'checkout-dir');
  const worktree = join(ROOT, 'idd-skill.issue-4375-feat-push-add-helper');
  const r = run({
    world: {
      [K.toplevel]: result(0, `${worktree}\n`),
      [K.worktrees]: result(0, worktreeList(primary, worktree)),
    },
    known: [primary, worktree],
  });
  assert.equal(r.report.steps[1]?.status, 'passed');
  const byBasename = run({
    world: {
      [K.toplevel]: result(
        0,
        `${join(ROOT, 'checkout-dir.issue-4375-feat-push-add-helper')}\n`,
      ),
      [K.worktrees]: result(0, worktreeList(primary, worktree)),
    },
    known: [
      primary,
      join(ROOT, 'checkout-dir.issue-4375-feat-push-add-helper'),
    ],
  });
  assertRefused(byBasename, 'location', NEXT.runFromWorktree, {
    exitStatus: undefined,
  });
});

test('an origin that is not on github.com builds the name from the primary basename', () => {
  const primary = join(ROOT, 'checkout-dir');
  const worktree = join(ROOT, 'checkout-dir.issue-4375-feat-push-add-helper');
  for (const origin of [
    result(2, '', "error: No such remote 'origin'"),
    result(0, 'git@gitlab.com:owner/other-name.git\n'),
    result(0, 'https://github.com.example.org/owner/other-name.git\n'),
    result(0, '/srv/git/other-name.git\n'),
  ]) {
    const r = run({
      world: {
        [K.origin]: origin,
        [K.toplevel]: result(0, `${worktree}\n`),
        [K.worktrees]: result(0, worktreeList(primary, worktree)),
      },
      known: [primary, worktree],
    });
    assert.equal(r.report.steps[1]?.status, 'passed', origin.stdout);
  }
});

test('github.com origin forms all yield the case-preserved repository name', () => {
  for (const url of [
    'https://github.com/Owner/MyApp.git',
    'https://github.com/Owner/MyApp',
    'https://github.com/Owner/MyApp/',
    'https://user@github.com/Owner/MyApp.git',
    'ssh://git@github.com/Owner/MyApp.git',
    'ssh://git@github.com:22/Owner/MyApp.git',
    'git@github.com:Owner/MyApp.git',
    'git@github.com:Owner/MyApp',
    'git@github.com:Owner/MyApp.git/',
    'git+ssh://git@github.com/Owner/MyApp.git',
    'ssh+git://git@github.com/Owner/MyApp.git',
  ]) {
    const primary = join(ROOT, 'unrelated');
    const worktree = join(ROOT, 'MyApp.issue-4375-feat-push-add-helper');
    const r = run({
      world: {
        [K.origin]: result(0, `${url}\n`),
        [K.toplevel]: result(0, `${worktree}\n`),
        [K.worktrees]: result(0, worktreeList(primary, worktree)),
      },
      known: [primary, worktree],
    });
    assert.equal(r.report.steps[1]?.status, 'passed', url);
  }
});

test('a github.com origin without an owner/repository path refuses', () => {
  const r = run({
    world: { [K.origin]: result(0, 'https://github.com/just-owner\n') },
  });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: 0 });
  assert.match(r.report.steps[1]?.reason ?? '', /owner\/repository/u);
});

test('a refused origin never echoes the credentials in its URL', () => {
  const token = 'ghp_SECRETTOKENVALUE';
  const r = run({
    world: {
      [K.origin]: result(
        0,
        `https://x-access-token:${token}@github.com/just-owner\n`,
      ),
    },
  });
  assertRefused(r, 'location', NEXT.runFromWorktree, { exitStatus: 0 });
  assert.doesNotMatch(JSON.stringify(r.report), new RegExp(token, 'u'));
});

// ---- Command line ----------------------------------------------------------

test('parseArgs requires --issue, --claim-id, and --agent-id and validates --nonce', () => {
  assert.deepEqual(
    parseArgs([
      '--issue',
      '4375',
      '--claim-id',
      'c',
      '--agent-id',
      AGENT_ID,
      '--nonce',
      'n',
      '--apply',
    ]),
    {
      help: false,
      issue: 4375,
      claimId: 'c',
      agentId: AGENT_ID,
      nonce: 'n',
      expectedScopeSha256: null,
      planComment: null,
      apply: true,
    },
  );
  assert.deepEqual(
    parseArgs(['--issue', '4375', '--claim-id', 'c', '--agent-id', AGENT_ID]),
    {
      help: false,
      issue: 4375,
      claimId: 'c',
      agentId: AGENT_ID,
      nonce: null,
      expectedScopeSha256: null,
      planComment: null,
      apply: false,
    },
  );
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs([]), /--issue is required/u);
  assert.throws(
    () => parseArgs(['--issue', '4375']),
    /--claim-id is required/u,
  );
  assert.throws(
    () => parseArgs(['--issue', '4375', '--claim-id', 'c']),
    /--agent-id is required/u,
  );
  assert.throws(
    () => parseArgs(['--issue', 'abc', '--claim-id', 'c']),
    /--issue/u,
  );
  assert.throws(
    () => parseArgs(['--issue', '0', '--claim-id', 'c']),
    /--issue/u,
  );
  assert.throws(
    () =>
      parseArgs([
        '--issue',
        '4375',
        '--claim-id',
        'c',
        '--agent-id',
        AGENT_ID,
        '--nonce',
        ' ',
      ]),
    /--nonce must not be empty/u,
  );
  assert.throws(() =>
    parseArgs([
      '--issue',
      '4375',
      '--claim-id',
      'c',
      '--agent-id',
      AGENT_ID,
      '--bogus',
    ]),
  );
  assert.throws(
    () =>
      parseArgs([
        '--issue',
        '4375',
        '--claim-id',
        'c',
        '--agent-id',
        AGENT_ID,
        '--expected-scope-sha256',
        'not-a-sha',
      ]),
    /--expected-scope-sha256 must be a 64-character SHA-256/u,
  );
});

test('runCli writes only the JSON report to stdout and maps failures to exit 1', () => {
  const chunks: string[] = [];
  const stdout = { write: (text: string) => chunks.push(text) };
  const { deps, world } = harness({
    gate: { ok: true, command: 'true', source: 'pre-push-validate' },
  });
  const argv = [
    '--issue',
    String(ISSUE),
    '--claim-id',
    CLAIM_ID,
    '--agent-id',
    AGENT_ID,
    '--apply',
  ];
  assert.equal(runCli(argv, deps, { cwd: WORKTREE, stdout }), 0);
  assert.equal(chunks.length, 1);
  const parsed = JSON.parse(chunks.join('')) as ClaimedPushReport;
  assert.equal(parsed.pushed, true);

  chunks.length = 0;
  world[K.gate] = result(3);
  assert.equal(runCli(argv, deps, { cwd: WORKTREE, stdout }), 1);
  assert.equal(JSON.parse(chunks.join('')).pushed, false);
});

test('runCli exits 0 on a passing dry run and 1 on a refused one', () => {
  const chunks: string[] = [];
  const stdout = { write: (text: string) => chunks.push(text) };
  const { deps, world } = harness({
    gate: { ok: true, command: 'true', source: 'pre-push-validate' },
  });
  const argv = ['--issue', String(ISSUE), '--claim-id', CLAIM_ID];
  argv.push('--agent-id', AGENT_ID);
  assert.equal(runCli(argv, deps, { cwd: WORKTREE, stdout }), 0);
  const dry = JSON.parse(chunks.join('')) as ClaimedPushReport;
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.pushed, false);

  chunks.length = 0;
  world[K.current] = result(0, 'main\n');
  assert.equal(runCli(argv, deps, { cwd: WORKTREE, stdout }), 1);
  assert.equal(
    (JSON.parse(chunks.join('')) as ClaimedPushReport).steps[1]?.status,
    'failed',
  );
});

test('runCli prints the usage for --help without running any command', () => {
  const chunks: string[] = [];
  const deps: ClaimedPushDeps = {
    run: () => assert.fail('no command may run for --help'),
    platform: 'linux',
    realpath: () => assert.fail('no path may be resolved for --help'),
    readGateCommand: () => assert.fail('no policy may be read for --help'),
    readPolicy: () => assert.fail('no policy may be read for --help'),
    readBaseText: () => assert.fail('no file may be read for --help'),
    parseCandidates: () => assert.fail('no body may be parsed for --help'),
  };
  const code = runCli(['--help'], deps, {
    stdout: { write: (text: string) => chunks.push(text) },
  });
  assert.equal(code, 0);
  assert.match(
    chunks.join(''),
    /^Usage:\n {2}node scripts\/claimed-push\.mjs/u,
  );
});

// ---- Production pieces -----------------------------------------------------

test('the production runner starts the real claim helper with the flags the assert uses', () => {
  const help = runProductionCommand({
    kind: 'helper',
    script: 'resume-claim-routing.mjs',
    args: ['--help'],
    cwd: tmpdir(),
  });
  assert.equal(help.status, 0, help.stderr);
  for (const flag of ['--assert', '--worktree', '--nonce', '--claim-id']) {
    assert.ok(`${help.stdout}${help.stderr}`.includes(flag), flag);
  }
});

test('the production runner reports a failure to start instead of throwing', () => {
  const missingDir = join(makeScratch(), 'does-not-exist');
  const git = runProductionCommand({
    kind: 'git',
    args: ['--version'],
    cwd: missingDir,
  });
  assert.equal(git.status, null);
  assert.ok((git.error ?? '') !== '');
  // Without admission, so this process never takes the host-local slot under
  // the suite's own state root; the admitted runs below use a child process.
  const gate = runProductionCommand({
    kind: 'gate',
    command: `"${process.execPath}" -e "process.exit(7)"`,
    cwd: tmpdir(),
    admission: false,
  });
  assert.equal(gate.status, 7);
});

test('the admitted gate spawn passes the gate string as the last argv element', () => {
  const script = join(ROOT, 'scripts', 'idd-local-admission.mjs');
  const request = {
    kind: 'gate',
    command: TRICKY_GATE,
    cwd: WORKTREE,
    admission: true,
  } as const;
  const admitted = gateSpawn(request, script);
  assert.deepEqual(admitted, {
    file: process.execPath,
    args: [script, '--', '/bin/sh', '-c', TRICKY_GATE],
    options: { cwd: WORKTREE, stdio: ['ignore', 2, 2] },
  });
  assert.equal(admitted.args?.at(-1), TRICKY_GATE);
  assert.equal(
    'env' in admitted.options,
    false,
    'the environment is inherited',
  );

  const direct = gateSpawn({ ...request, admission: false }, script);
  assert.deepEqual(direct, {
    file: TRICKY_GATE,
    options: { cwd: WORKTREE, shell: true, stdio: ['ignore', 2, 2] },
  });
});

test('an admission script missing from the payload cannot start', () => {
  const missingScriptPath = join(makeScratch(), 'idd-local-admission.mjs');
  const missing = runGate(
    { kind: 'gate', command: 'exit 0', cwd: tmpdir(), admission: true },
    missingScriptPath,
  );
  assert.equal(missing.status, null);
  assert.equal(missing.signal, null);
  assert.equal(missing.error, `${missingScriptPath} does not exist`);
});

test('a helper script missing from the bundle cannot start', () => {
  const missing = runProductionCommand({
    kind: 'helper',
    script: 'no-such-helper.mjs',
    args: [],
    cwd: tmpdir(),
  });
  assert.equal(missing.status, null);
  assert.equal(missing.signal, null);
  assert.match(missing.error ?? '', /no-such-helper\.mjs does not exist/u);
});

const scratch: string[] = [];
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claimed-push-test-'));
  scratch.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A POSIX host with `flock(1)` on PATH. */
const HAS_FLOCK =
  process.platform !== 'win32' &&
  findExecutableOnPath('flock', process.env) !== null;

/**
 * The real-lock rows also need `ps`: once idd-local-admission has found
 * `flock`, it refuses without a usable `ps`.
 */
const REAL_LOCK = HAS_FLOCK && findExecutableOnPath('ps', process.env) !== null;

/**
 * An admitted gate with the default policy starts on this host: it takes the
 * lock, or runs directly after the notice where `flock` is missing.
 */
const ADMITTED_GATE_STARTS =
  process.platform !== 'win32' && (REAL_LOCK || !HAS_FLOCK);

const LOCK_RELATIVE = join('idd-skill', 'local-admission', 'validate.lock');

interface ChildRun {
  status: number | null;
  stdout: string;
  stderr: string;
  report: ClaimedPushReport;
}

/**
 * Run `runCli --apply` in a child process with every command stubbed except
 * the gate, which goes through the production runner in `cwd`. The child gets
 * its own state root, so an admitted gate never takes the slot under the
 * suite's (`tests/isolate-state.mts` would report the lock file as a leak),
 * and `IDD_LOCAL_ADMISSION` is deleted from its base environment, because the
 * suite itself can run under admission (as `makeHarness` in
 * `tests/idd-local-admission.test.mts` does).
 */
function runCliInChild(options: {
  gateCommand: string;
  cwd: string;
  state: string;
  platform?: NodeJS.Platform;
  source?: 'pre-push-validate-windows' | 'pre-push-validate';
  env?: Record<string, string>;
}): ChildRun {
  const moduleUrl = pathToFileURL(
    resolve(import.meta.dirname, '../src/scripts/claimed-push.mts'),
  ).href;
  const parserUrl = pathToFileURL(
    resolve(
      import.meta.dirname,
      '../src/scripts/discover-shared-file-overlap.mts',
    ),
  ).href;
  const fixture = join(makeScratch(), 'fixture.mjs');
  writeFileSync(
    fixture,
    `import { runCli, runProductionCommand } from ${JSON.stringify(moduleUrl)};
import { parseCandidateFiles } from ${JSON.stringify(parserUrl)};
const [worldJson, gateCommand, cwd, platform, source = 'pre-push-validate'] = process.argv.slice(2);
const world = JSON.parse(worldJson);
const counts = {};
const run = (request) => {
  if (request.kind === 'gate') return runProductionCommand({ ...request, cwd });
  const key = request.kind === 'helper'
    ? (request.script === ${JSON.stringify(AUDIT_SCRIPT)} ? 'audit' : 'assert')
    : request.kind + ' ' + request.args.join(' ');
  const entry = world[key];
  if (entry === undefined) throw new Error('unexpected command: ' + key);
  const list = Array.isArray(entry) ? entry : [entry];
  const index = counts[key] ?? 0;
  counts[key] = index + 1;
  return list[Math.min(index, list.length - 1)];
};
const deps = {
  run,
  platform,
  realpath: (path) => path,
  readGateCommand: () => ({ ok: true, command: gateCommand, source }),
  readPolicy: () => ({ ok: true, policy: null }),
  readBaseText: () => ({ status: 'absent' }),
  parseCandidates: parseCandidateFiles,
};
process.exitCode = runCli(
  [
    '--issue',
    '${ISSUE}',
    '--claim-id',
    '${CLAIM_ID}',
    '--agent-id',
    '${AGENT_ID}',
    '--apply',
  ],
  deps,
  { cwd },
);
`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_STATE_HOME: options.state,
    LOCALAPPDATA: join(options.state, 'local-appdata'),
  };
  delete env.IDD_LOCAL_ADMISSION;
  Object.assign(env, options.env);
  const child = spawnSync(
    process.execPath,
    [
      fixture,
      JSON.stringify(defaultWorld()),
      options.gateCommand,
      options.cwd,
      options.platform ?? process.platform,
      options.source ?? 'pre-push-validate',
    ],
    { encoding: 'utf8', env, timeout: 120_000 },
  );
  assert.equal(child.error, undefined, child.stderr);
  return {
    status: child.status,
    stdout: child.stdout,
    stderr: child.stderr,
    report: JSON.parse(child.stdout) as ClaimedPushReport,
  };
}

/** A scratch directory with a `.git` entry, and optionally a policy file. */
function makeRepoDir(policy?: unknown): string {
  const dir = makeScratch();
  mkdirSync(join(dir, '.git'));
  if (policy !== undefined) {
    writePolicy(dir, JSON.stringify(policy));
  }
  return dir;
}

function readOut(dir: string, name = 'out.txt'): string | null {
  try {
    return readFileSync(join(dir, name), 'utf8');
  } catch {
    return null;
  }
}

test('a gate that prints to stdout leaves stdout holding only the report', {
  // On win32 the gate runs in a shell directly; elsewhere it is admitted.
  skip: process.platform !== 'win32' && !ADMITTED_GATE_STARTS,
}, () => {
  const dir = makeScratch();
  const gateScript = join(dir, 'gate.mjs');
  writeFileSync(gateScript, "process.stdout.write('gate-says-hello\\n');\n");
  const child = runCliInChild({
    gateCommand: `"${process.execPath}" "${gateScript}"`,
    cwd: dir,
    state: makeScratch(),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.report.pushed, true);
  assert.doesNotMatch(child.stdout, /gate-says-hello/u);
  assert.match(child.stderr, /gate-says-hello/u);
});

test('a real admitted gate runs the configured string intact', {
  skip: !ADMITTED_GATE_STARTS,
}, () => {
  const cwd = makeRepoDir();
  const state = makeScratch();
  const child = runCliInChild({
    gateCommand: TRICKY_GATE,
    cwd,
    state,
    platform: 'linux',
    env: { PROBE_4525: 'probe value' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.report.steps[4]?.status, 'passed');
  // The admitted gate sees IDD_LOCAL_ADMISSION=1 only when it holds the lock.
  assert.equal(
    readOut(cwd),
    `it's|a&&b|probe value|${REAL_LOCK ? '1' : 'unset'}`,
  );
  assert.equal(existsSync(join(state, LOCK_RELATIVE)), REAL_LOCK);
  if (!REAL_LOCK) {
    assert.match(child.stderr, /flock is not available/u);
  }
});

test('with admission disabled the gate still runs and its own status decides', {
  skip: process.platform === 'win32',
}, () => {
  const cwd = makeRepoDir({ localExec: { admission: { enabled: false } } });
  const state = makeScratch();
  const failing = runCliInChild({
    gateCommand: `printf '%s' "\${IDD_LOCAL_ADMISSION-unset}" > out.txt; exit 3`,
    cwd,
    state,
    platform: 'linux',
  });
  assert.equal(failing.status, 1);
  const step = failing.report.steps[4];
  assert.equal(step?.status, 'failed');
  assert.equal(step?.exitStatus, 3);
  // Admission is decided by platform, not by the config, so an exit 3 still
  // gets the stderr-conditional action; its fallback clause is the rerun.
  assert.equal(step?.nextAction, ADMISSION_NEXT.outcomeUnknown);
  assert.equal(failing.report.pushed, false);
  // claimed-push added no IDD_LOCAL_ADMISSION, and the disabled admission
  // passed its own environment to the gate as it was.
  assert.equal(readOut(cwd), 'unset');

  const passing = runCliInChild({
    gateCommand: 'printf ok > ok.txt',
    cwd,
    state,
    platform: 'linux',
  });
  assert.equal(passing.status, 0, passing.stderr);
  assert.equal(passing.report.pushed, true);
  assert.equal(readOut(cwd, 'ok.txt'), 'ok');
  assert.equal(existsSync(join(state, LOCK_RELATIVE)), false);
});

test('an inherited IDD_LOCAL_ADMISSION reaches the admitted gate unchanged', {
  skip: process.platform === 'win32',
}, () => {
  const cwd = makeRepoDir();
  const state = makeScratch();
  const child = runCliInChild({
    gateCommand: `printf '%s' "\${IDD_LOCAL_ADMISSION-unset}" > out.txt`,
    cwd,
    state,
    platform: 'linux',
    env: { IDD_LOCAL_ADMISSION: 'inherited-4525' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(readOut(cwd), 'inherited-4525');
  // A set variable makes idd-local-admission run the gate without the lock.
  assert.equal(existsSync(join(state, LOCK_RELATIVE)), false);
});

test('a real admission refusal exits 2 before the gate starts', {
  // The cap is checked once flock is found, before the ps check.
  skip: !HAS_FLOCK,
}, () => {
  const cwd = makeRepoDir({ localExec: { admission: { maxConcurrent: 9 } } });
  const child = runCliInChild({
    gateCommand: 'printf started > out.txt',
    cwd,
    state: makeScratch(),
    platform: 'linux',
  });
  assert.equal(child.status, 1);
  const step = child.report.steps[4];
  assert.equal(step?.status, 'failed');
  assert.equal(step?.exitStatus, 2);
  assert.equal(step?.nextAction, ADMISSION_NEXT.refused);
  assert.equal(child.report.pushed, false);
  assert.match(child.stderr, /local-admission: .*; command not started/u);
  assert.equal(readOut(cwd), null, 'the gate never started');
});

test('a host without flock prints the notice and the admitted gate still passes', {
  skip: process.platform === 'win32',
}, () => {
  const cwd = makeRepoDir();
  const state = makeScratch();
  const child = runCliInChild({
    gateCommand: 'printf ok > out.txt',
    cwd,
    state,
    platform: 'linux',
    env: { PATH: makeScratch() },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.report.steps[4]?.status, 'passed');
  assert.match(
    child.stderr,
    /local-admission: flock is not available on this host/u,
  );
  assert.equal(readOut(cwd), 'ok');
  assert.equal(existsSync(join(state, LOCK_RELATIVE)), false);
});

function writePolicy(dir: string, text: string): void {
  mkdirSync(join(dir, '.github', 'idd'), { recursive: true });
  writeFileSync(join(dir, '.github', 'idd', 'config.json'), text);
}

test('the effective gate command is read from the worktree policy', () => {
  const dir = makeScratch();
  const env = { GITHUB_ACTIONS: 'true' };
  writePolicy(
    dir,
    JSON.stringify({ commands: { 'pre-push-validate': '  pnpm run check  ' } }),
  );
  assert.deepEqual(readEffectiveGateCommand(dir, { env }), {
    ok: true,
    command: 'pnpm run check',
    source: 'pre-push-validate',
  });

  const absent = makeScratch();
  assert.equal(readEffectiveGateCommand(absent, { env }).ok, false);

  const blank = makeScratch();
  writePolicy(
    blank,
    JSON.stringify({ commands: { 'pre-push-validate': ' ' } }),
  );
  assert.equal(readEffectiveGateCommand(blank, { env }).ok, false);

  const missingKey = makeScratch();
  writePolicy(
    missingKey,
    JSON.stringify({ commands: { 'fix-validate': 'x' } }),
  );
  assert.equal(readEffectiveGateCommand(missingKey, { env }).ok, false);

  const malformed = makeScratch();
  writePolicy(malformed, '{ not json');
  const refusal = readEffectiveGateCommand(malformed, { env });
  assert.equal(refusal.ok, false);
  assert.match(refusal.ok ? '' : refusal.reason, /unreadable/u);
});

test('a broken repository policy never falls through to a user-global command', () => {
  const dir = makeScratch();
  const configHome = makeScratch();
  mkdirSync(join(configHome, 'idd-skill'), { recursive: true });
  writeFileSync(
    join(configHome, 'idd-skill', 'config.json'),
    JSON.stringify({ commands: { 'pre-push-validate': 'echo user-global' } }),
  );
  writePolicy(dir, '{ not json');
  const refusal = readEffectiveGateCommand(dir, {
    env: { XDG_CONFIG_HOME: configHome },
    homedir: configHome,
  });
  assert.equal(refusal.ok, false);
  assert.match(refusal.ok ? '' : refusal.reason, /unreadable/u);
});

test('a minimal repository policy file takes the gate command from the user-global tier', () => {
  const dir = makeScratch();
  const configHome = makeScratch();
  mkdirSync(join(configHome, 'idd-skill'), { recursive: true });
  writeFileSync(
    join(configHome, 'idd-skill', 'config.json'),
    JSON.stringify({ commands: { 'pre-push-validate': 'echo user-global' } }),
  );
  const options = { env: { XDG_CONFIG_HOME: configHome }, homedir: configHome };
  for (const policy of [{}, { commands: { 'fix-validate': 'echo fix' } }]) {
    writePolicy(dir, JSON.stringify(policy));
    assert.deepEqual(readEffectiveGateCommand(dir, options), {
      ok: true,
      command: 'echo user-global',
      source: 'pre-push-validate',
    });
  }
  writePolicy(dir, JSON.stringify({ commands: { 'pre-push-validate': 42 } }));
  assert.equal(readEffectiveGateCommand(dir, options).ok, false);

  // Under GitHub Actions the user-global tier is not read at all.
  writePolicy(dir, JSON.stringify({}));
  const ci = readEffectiveGateCommand(dir, {
    ...options,
    env: { ...options.env, GITHUB_ACTIONS: 'true' },
  });
  assert.equal(ci.ok, false);
  assert.match(ci.ok ? '' : ci.reason, /not configured/u);
});

test('a user-global gate command applies when the repository has no policy file', () => {
  const dir = makeScratch();
  const configHome = makeScratch();
  mkdirSync(join(configHome, 'idd-skill'), { recursive: true });
  writeFileSync(
    join(configHome, 'idd-skill', 'config.json'),
    JSON.stringify({ commands: { 'pre-push-validate': 'echo user-global' } }),
  );
  const options = { env: { XDG_CONFIG_HOME: configHome }, homedir: configHome };
  assert.deepEqual(readEffectiveGateCommand(dir, options), {
    ok: true,
    command: 'echo user-global',
    source: 'pre-push-validate',
  });
  writePolicy(
    dir,
    JSON.stringify({ commands: { 'pre-push-validate': 'echo repository' } }),
  );
  assert.deepEqual(readEffectiveGateCommand(dir, options), {
    ok: true,
    command: 'echo repository',
    source: 'pre-push-validate',
  });
});

// ---- Scope step (issue 4480) -----------------------------------------------

interface CliRun {
  code: unknown;
  report: ClaimedPushReport;
  h: Harness;
}

/** Run the CLI over a harness and parse its report. */
function cliRun(scenario: Scenario, apply = false): CliRun {
  const h = harness(scenario);
  const chunks: string[] = [];
  const argv = [
    '--issue',
    String(ISSUE),
    '--claim-id',
    CLAIM_ID,
    '--agent-id',
    AGENT_ID,
    '--nonce',
    NONCE,
    ...(scenario.input?.expectedScopeSha256 === undefined ||
    scenario.input.expectedScopeSha256 === null
      ? []
      : ['--expected-scope-sha256', scenario.input.expectedScopeSha256]),
    ...(apply ? ['--apply'] : []),
  ];
  const code = runCli(argv, h.deps, {
    cwd: WORKTREE,
    stdout: { write: (text: string) => chunks.push(text) },
  });
  const report = JSON.parse(chunks.join('')) as ClaimedPushReport;
  assertReportInvariants(report);
  return { code, report, h };
}

/** The canonical paths a copy leads with. */
function canonicalOf(copy: string): string[] {
  const head = '## Candidate files\n\n';
  assert.ok(copy.startsWith(head), 'the copy leads with the canonical section');
  const section = copy.slice(head.length, copy.indexOf('\n\n', head.length));
  return section.split('\n').map((line) => {
    const match = /^- `(.*)`$/u.exec(line);
    assert.ok(match?.[1] !== undefined, line);
    return match[1];
  });
}

/** The effort reading at the start of an effort-candidate-file-limit detail. */
function effortReading(output: string): string {
  const report = JSON.parse(output) as {
    findings: { id: string; detail: string }[];
  };
  const detail =
    report.findings.find((finding) => finding.id === EFFORT_FINDING)?.detail ??
    '';
  const match =
    /^(?:not applicable: [^;,]*|effort [SML](?: with \d+ candidate files? exceeds| with \d+ candidate file\(s\) is within)?)/u.exec(
      detail,
    );
  assert.ok(match, detail);
  return match[0];
}

function bodyWithMarker(marker: string, extra = ''): string {
  return [
    '## Background',
    '',
    'The helper pushes a claimed branch.',
    '',
    '## Candidate files',
    '',
    '- `src/scripts/claimed-push.mts`',
    '',
    ...(extra === '' ? [] : [extra, '']),
    marker,
    '',
  ].join('\n');
}

function issueBodyWithEffort(
  effort: 'S' | 'M' | 'L',
  candidates: readonly string[],
  newline = '\n',
  includeCandidateSection = true,
): string {
  const lines = ['## Background', '', 'The helper reassesses scope.', ''];
  if (includeCandidateSection) {
    lines.push(
      '## Candidate files',
      '',
      ...candidates.map((path) => `- \`${path}\``),
      '',
    );
  }
  lines.push(
    '## Proposed change',
    '',
    'Reassess a low estimate from the current scope.',
    '',
    `_Effort: ${effort} -- author-estimated size; a soft autopilot selection tie-breaker only._`,
    '',
    `<!-- idd-skill-effort: ${effort} -->`,
    '',
  );
  return lines.join(newline);
}

function forceEffortFindingFailure(request: CommandRequest): CommandResult {
  const result_ = realAudit(request);
  const report = JSON.parse(result_.stdout) as {
    passed: boolean;
    findings: { id: string; result: string; detail: string }[];
  };
  const finding = report.findings.find((entry) => entry.id === EFFORT_FINDING);
  assert.ok(finding);
  finding.result = 'fail';
  finding.detail = 'forced M audit failure';
  report.passed = false;
  return result(1, `${JSON.stringify(report)}\n`);
}

test('a hidden-only effort marker whose canonical paths exceed the limit is unusable evidence and fails scope in the dry run', () => {
  const { code, report, h } = cliRun({
    world: { [K.diff]: result(0, nulList(manyPaths(9))), [K.audit]: realAudit },
  });
  assert.equal(code, 1);
  const scope = report.steps[2];
  assert.equal(scope?.id, 'scope');
  assert.equal(scope?.status, 'failed');
  assert.equal(scope?.nextAction, SCOPE_NEXT.overrun);
  assert.equal(scope?.exitStatus, 1);
  assert.equal(scope?.assessment?.disposition, 'not-assessed');
  assert.match(scope?.reason ?? '', /no numerical advisory applies/u);
  assert.match(
    scope?.reason ?? '',
    /fails with the canonical paths: effort M with 9 candidate files exceeds the limit of 8/u,
  );
  assert.doesNotMatch(scope?.reason ?? '', /fails on the issue body/u);
  assert.match(scope?.reason ?? '', /9 canonical path\(s\)/u);
  assert.match(scope?.reason ?? '', /src\/scripts\/p8\.mts/u);
  assert.match(scope?.reason ?? '', /no "\/" or "\." or with whitespace/u);
  assert.deepEqual(
    report.steps.slice(3).map((step) => [step.id, step.status]),
    [
      ['plan', 'skipped'],
      ['gate', 'skipped'],
      ['reassert', 'skipped'],
      ['push', 'skipped'],
    ],
  );
  assert.equal(h.count(K.gate), 0);
  assert.equal(report.pushed, false);
});

test('a hidden-only effort marker whose body list is over the limit is unusable evidence and fails scope', () => {
  const r = run({
    world: {
      [K.issueView]: result(0, issueJson(issueBody(manyPaths(9)))),
      [K.audit]: realAudit,
    },
  });
  assertRefused(r, 'scope', SCOPE_NEXT.overrun, { exitStatus: 1 });
  assert.equal(stepOf(r, 'scope').assessment?.disposition, 'not-assessed');
  assert.match(
    stepOf(r, 'scope').reason,
    /fails on the issue body: effort M with 9 candidate files exceeds the limit of 8/u,
  );
  assert.equal(r.count(K.status), 0);
});

test('a body and canonical paths both within the limit pass scope in the dry run', () => {
  const { code, report, h } = cliRun({ world: { [K.audit]: realAudit } });
  assert.equal(code, 0);
  assert.deepEqual(
    report.steps.map((step) => step.status),
    ['passed', 'passed', 'passed', 'skipped', 'skipped', 'skipped', 'skipped'],
  );
  assert.equal(report.steps[2]?.exitStatus, 0);
  assert.match(report.steps[3]?.reason ?? '', /dry run/u);
  assert.equal(h.count(K.gate), 0);
  assert.equal(h.count(K.audit), 2);
});

test('a coherent S estimate is reassessed as M when only the canonical S audit fails', () => {
  const body = issueBodyWithEffort('S', []);
  const { code, report, h } = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(body)),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  const scope = report.steps[2];
  assert.equal(code, 0);
  assert.equal(scope?.status, 'passed');
  assert.equal(scope?.assessment?.estimatedEffort, 'S');
  assert.equal(scope?.assessment?.effectiveEffort, 'M');
  assert.equal(scope?.assessment?.correctionApplied, true);
  assert.equal(scope?.assessment?.actualCanonicalPathCount, 4);
  assert.equal(scope?.assessment?.originalBodySha256?.length, 64);
  assert.equal(scope?.assessment?.originalIssueBodyAudit.result, 'pass');
  assert.equal(scope?.assessment?.originalCanonicalPathsAudit.result, 'fail');
  assert.equal(scope?.assessment?.correctedIssueBodyAudit?.result, 'pass');
  assert.equal(scope?.assessment?.correctedCanonicalPathsAudit?.result, 'pass');
  assert.equal(scope?.assessment?.assessmentSha256?.length, 64);
  assert.equal(h.count(K.audit), 4);
  const inputs = auditInputs({ report, calls: h.calls, count: h.count });
  assert.equal(inputs[0], body);
  assert.equal(
    inputs[2],
    body
      .replace('_Effort: S', '_Effort: M')
      .replace('idd-skill-effort: S', 'idd-skill-effort: M'),
  );
  assert.equal(
    inputs[3],
    `## Candidate files\n\n${manyPaths(4)
      .map((path) => `- \`${path}\``)
      .join('\n')}\n\n${inputs[2]}`,
  );
  assert.equal(
    body.includes('_Effort: S'),
    true,
    'the source body stays unchanged',
  );
});

test('an explicit visible mismatch blocks in-limit S while unavailable stays compatible', () => {
  const coherentBody = issueBodyWithEffort('S', []);
  const mismatchedBody = coherentBody.replace('_Effort: S', '_Effort: M');
  const run = (agreement: 'fail' | 'unavailable') =>
    cliRun({
      world: {
        [K.issueView]: result(
          0,
          issueJson(agreement === 'fail' ? mismatchedBody : coherentBody),
        ),
        [K.diff]: result(0, nulList(manyPaths(2))),
        [K.audit]: auditResult(
          'pass',
          'effort S with 2 candidate files is within the limit of 3',
          agreement === 'fail' ? 1 : 0,
          agreement,
        ),
      },
    });

  const failedAgreement = run('fail');
  const failedScope = failedAgreement.report.steps[2];
  assert.equal(failedAgreement.code, 1);
  assert.equal(failedScope?.status, 'failed');
  assert.equal(failedScope?.nextAction, NEXT.stopAndReport);
  assert.equal(failedScope?.exitStatus, 1);
  assert.match(
    failedScope?.reason ?? '',
    /effort-visible-line-agreement fails/u,
  );
  assert.equal(
    failedScope?.assessment?.originalIssueBodyAudit.visibleLineAgreement,
    'fail',
  );
  assert.equal(failedScope?.assessment?.correctionApplied, false);

  const unavailableAgreement = run('unavailable');
  const compatibleScope = unavailableAgreement.report.steps[2];
  assert.equal(unavailableAgreement.code, 0);
  assert.equal(compatibleScope?.status, 'passed');
  assert.equal(
    compatibleScope?.assessment?.originalIssueBodyAudit.visibleLineAgreement,
    'unavailable',
  );
});

test('the correction runs when the original body S audit fails, with either or both S audits failing', () => {
  const cases = [
    { bodyCandidates: [], diffCount: 4, body: 'pass', canonical: 'fail' },
    {
      bodyCandidates: manyPaths(4),
      diffCount: 2,
      body: 'fail',
      canonical: 'pass',
    },
    {
      bodyCandidates: manyPaths(4),
      diffCount: 4,
      body: 'fail',
      canonical: 'fail',
    },
  ] as const;
  for (const scenario of cases) {
    const body = issueBodyWithEffort('S', scenario.bodyCandidates);
    const { code, report } = cliRun({
      world: {
        [K.issueView]: result(0, issueJson(body)),
        [K.diff]: result(0, nulList(manyPaths(scenario.diffCount))),
        [K.audit]: realAudit,
      },
    });
    const assessment = report.steps[2]?.assessment;
    assert.equal(code, 0);
    assert.equal(assessment?.correctionApplied, true);
    assert.equal(assessment?.originalIssueBodyAudit.result, scenario.body);
    assert.equal(
      assessment?.originalCanonicalPathsAudit.result,
      scenario.canonical,
    );
  }
});

test('S at three stays within estimate, four through eight paths take the S-to-M copy, and nine or more are advisory drift', () => {
  const three = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList(manyPaths(3))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(three.code, 0);
  assert.equal(three.report.steps[2]?.assessment?.correctionApplied, false);
  assert.equal(three.report.steps[2]?.assessment?.effectiveEffort, 'S');
  assert.equal(
    three.report.steps[2]?.assessment?.disposition,
    'within-estimate',
  );

  const eightPaths = [...manyPaths(6), 'README', 'path with spaces.mts'];
  const eight = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList(eightPaths)),
      [K.audit]: realAudit,
    },
  });
  assert.equal(eight.code, 0);
  assert.equal(eight.report.steps[2]?.assessment?.actualCanonicalPathCount, 8);
  assert.equal(eight.report.steps[2]?.assessment?.auditParsedPathCount, 6);
  assert.equal(eight.report.steps[2]?.assessment?.correctionApplied, true);
  assert.equal(
    eight.report.steps[2]?.assessment?.disposition,
    'advisory-drift',
  );

  for (const [actual, parsed, withOmissions] of [
    [9, 7, [...manyPaths(7), 'README', 'path with spaces.mts']],
    [12, 12, manyPaths(12)],
  ] as const) {
    const over = cliRun({
      world: {
        [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
        [K.diff]: result(0, nulList(withOmissions)),
        [K.audit]: realAudit,
      },
    });
    const scope = over.report.steps[2];
    const assessment = scope?.assessment;
    assert.equal(over.code, 0, String(actual));
    assert.equal(scope?.status, 'passed', String(actual));
    assert.equal(scope?.exitStatus, 0, String(actual));
    assert.equal(assessment?.actualCanonicalPathCount, actual);
    assert.equal(assessment?.auditParsedPathCount, parsed);
    assert.equal(assessment?.estimatedEffort, 'S');
    assert.equal(assessment?.effectiveEffort, 'S', 'no effort L is assigned');
    assert.equal(assessment?.correctionApplied, false);
    assert.equal(assessment?.disposition, 'advisory-drift');
    assert.equal(assessment?.originalCanonicalPathsAudit.result, 'fail');
    assert.match(
      assessment?.originalCanonicalPathsAudit.detail ?? '',
      /exceeds the limit of 3/u,
    );
    assert.equal(assessment?.correctedIssueBodyAudit, undefined);
    assert.equal(over.h.count(K.audit), 2, 'no M copy is audited above eight');
    assert.match(scope?.reason ?? '', /advisory estimate drift/u);
    assert.match(scope?.reason ?? '', /measures breadth, not intent/u);
    assert.doesNotMatch(JSON.stringify(over.report), /"L"/u);
  }
});

test('M at eight stays within estimate, while nine and twelve are advisory drift with raw counts and no effort L', () => {
  const withinEight = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('M', []))),
      [K.diff]: result(0, nulList(manyPaths(8))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(
    withinEight.report.steps[2]?.assessment?.disposition,
    'within-estimate',
  );
  for (const count of [9, 12]) {
    const body = issueBodyWithEffort('M', []);
    const dry = cliRun({
      world: {
        [K.issueView]: result(0, issueJson(body)),
        [K.diff]: result(0, nulList(manyPaths(count))),
        [K.audit]: realAudit,
      },
    });
    const scope = dry.report.steps[2];
    const assessment = scope?.assessment;
    assert.equal(dry.code, 0, String(count));
    assert.equal(scope?.status, 'passed');
    assert.equal(assessment?.disposition, 'advisory-drift');
    assert.equal(assessment?.estimatedEffort, 'M');
    assert.equal(assessment?.effectiveEffort, 'M');
    assert.equal(assessment?.correctionApplied, false);
    assert.equal(assessment?.actualCanonicalPathCount, count);
    assert.equal(assessment?.auditParsedPathCount, count);
    assert.equal(assessment?.originalIssueBodyAudit.result, 'pass');
    assert.equal(assessment?.originalCanonicalPathsAudit.result, 'fail');
    assert.match(
      assessment?.originalCanonicalPathsAudit.detail ?? '',
      new RegExp(`${count} candidate files exceeds the limit of 8`, 'u'),
    );
    assert.equal(dry.h.count(K.audit), 2);
    assert.equal(
      dry.h.calls.some(
        (call) => call.kind === 'gh' && call.args.includes('edit'),
      ),
      false,
      'the issue body is never written',
    );

    // The same advisory result applies, with no SHA required, in apply mode.
    const applied = run({
      world: {
        [K.issueView]: result(0, issueJson(body)),
        [K.diff]: result(0, nulList(manyPaths(count))),
        [K.audit]: realAudit,
      },
    });
    assert.equal(stepOf(applied, 'scope').status, 'passed');
    assert.equal(
      stepOf(applied, 'scope').assessment?.assessmentSha256,
      assessment?.assessmentSha256,
      'dry-run and apply share one assessment identity',
    );
    assert.equal(applied.report.pushed, true);
  }
});

test('each original audit can fail separately above eight and the drift stays advisory', () => {
  const cases = [
    {
      name: 'body list over eight, canonical within the S limit',
      bodyCandidates: manyPaths(9),
      diffCount: 2,
      body: 'fail',
      canonical: 'pass',
    },
    {
      name: 'body within M, canonical over eight',
      bodyCandidates: manyPaths(5),
      diffCount: 12,
      body: 'fail',
      canonical: 'fail',
    },
    {
      name: 'empty body list, canonical over eight',
      bodyCandidates: [],
      diffCount: 12,
      body: 'pass',
      canonical: 'fail',
    },
  ] as const;
  for (const scenario of cases) {
    const r = cliRun({
      world: {
        [K.issueView]: result(
          0,
          issueJson(issueBodyWithEffort('S', scenario.bodyCandidates)),
        ),
        [K.diff]: result(0, nulList(manyPaths(scenario.diffCount))),
        [K.audit]: realAudit,
      },
    });
    const assessment = r.report.steps[2]?.assessment;
    assert.equal(r.code, 0, scenario.name);
    assert.equal(assessment?.disposition, 'advisory-drift', scenario.name);
    assert.equal(assessment?.correctionApplied, false, scenario.name);
    assert.equal(
      assessment?.originalIssueBodyAudit.result,
      scenario.body,
      scenario.name,
    );
    assert.equal(
      assessment?.originalCanonicalPathsAudit.result,
      scenario.canonical,
      scenario.name,
    );
    assert.equal(r.h.count(K.audit), 2, scenario.name);
  }
});

test('actual paths over the limit that the audit parser omits are advisory evidence for S and M', () => {
  const omitted = ['README', 'path with spaces.mts'];
  const m = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('M', []))),
      [K.diff]: result(0, nulList([...manyPaths(7), ...omitted])),
      [K.audit]: realAudit,
    },
  });
  const mAssessment = m.report.steps[2]?.assessment;
  assert.equal(m.code, 0);
  assert.equal(mAssessment?.originalCanonicalPathsAudit.result, 'pass');
  assert.equal(mAssessment?.actualCanonicalPathCount, 9);
  assert.equal(mAssessment?.auditParsedPathCount, 7);
  assert.equal(mAssessment?.disposition, 'advisory-drift');

  const s = run({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList([...manyPaths(3), 'README'])),
      [K.audit]: realAudit,
    },
  });
  const sAssessment = stepOf(s, 'scope').assessment;
  assert.equal(sAssessment?.originalCanonicalPathsAudit.result, 'pass');
  assert.equal(sAssessment?.actualCanonicalPathCount, 4);
  assert.equal(sAssessment?.disposition, 'advisory-drift');
  assert.equal(
    sAssessment?.correctionApplied,
    false,
    'a passing audit never adds a required SHA',
  );
  assert.equal(s.report.pushed, true);
});

test('a split child the audit exempts over its limit is not assessed, and a body list over the limit is advisory drift', () => {
  const split = issueBodyWithEffort('M', []).replace(
    'The helper reassesses scope.\n',
    'The helper reassesses scope.\n\nSplit out of #4375\n',
  );
  assert.ok(split.includes('Split out of #4375'));
  const exempt = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(split)),
      [K.diff]: result(0, nulList(manyPaths(12))),
      [K.audit]: realAudit,
    },
  });
  const exemptScope = exempt.report.steps[2];
  assert.equal(exempt.code, 0);
  assert.equal(
    exemptScope?.assessment?.originalCanonicalPathsAudit.result,
    'pass',
  );
  assert.equal(exemptScope?.assessment?.disposition, 'not-assessed');
  assert.doesNotMatch(exemptScope?.reason ?? '', /advisory estimate drift/u);

  const bodyOnly = cliRun({
    world: {
      [K.issueView]: result(
        0,
        issueJson(issueBodyWithEffort('M', manyPaths(12))),
      ),
      [K.diff]: result(0, nulList(manyPaths(2))),
      [K.audit]: realAudit,
    },
  });
  const bodyScope = bodyOnly.report.steps[2];
  assert.equal(bodyOnly.code, 0);
  assert.equal(bodyScope?.assessment?.originalIssueBodyAudit.result, 'fail');
  assert.equal(
    bodyScope?.assessment?.originalCanonicalPathsAudit.result,
    'pass',
  );
  assert.equal(bodyScope?.assessment?.disposition, 'advisory-drift');
  assert.equal(bodyScope?.assessment?.actualCanonicalPathCount, 2);
  assert.equal(bodyOnly.h.count(K.audit), 2);
});

// ---- Advisory-only estimate drift evidence (issue 5221) ---------------------
//
// These fixtures pin what the D2 scope step does with a count-only difference,
// next to the F2/F3 fixtures of the same title prefix in
// tests/pre-merge-readiness.test.mts. They add no behavior: D2 already treats a
// count over a coherent S or M estimate as advisory evidence, and the trust
// table in docs/idd-helper-scripts.md names these tests by title.

/** An S or M body that lists `listedCount` of the `manyPaths` paths. */
function estimateBody(effort: 'S' | 'M', listedCount: number): string {
  return issueBodyWithEffort(effort, manyPaths(listedCount));
}

/** The world of one count-only case: the body's estimate and the diff paths. */
function estimateWorld(
  effort: 'S' | 'M',
  listedCount: number,
  changed: readonly string[],
): Record<string, Responses> {
  return {
    [K.issueView]: result(0, issueJson(estimateBody(effort, listedCount))),
    [K.diff]: result(0, nulList(changed)),
    [K.audit]: realAudit,
  };
}

test('advisory evidence (#5221): the listed S and M count differences are advisory drift at D2, and only S 3 against 5 takes the S-to-M copy', () => {
  for (const { effort, listed, actual, corrected } of [
    { effort: 'S', listed: 3, actual: 5, corrected: true },
    { effort: 'S', listed: 3, actual: 9, corrected: false },
    { effort: 'S', listed: 3, actual: 12, corrected: false },
    { effort: 'M', listed: 8, actual: 9, corrected: false },
    { effort: 'M', listed: 8, actual: 12, corrected: false },
  ] as const) {
    const name = `${effort} ${listed} against ${actual}`;
    const r = cliRun({
      world: estimateWorld(effort, listed, manyPaths(actual)),
    });
    const scope = r.report.steps[2];
    assert.equal(r.code, 0, name);
    assert.equal(scope?.status, 'passed', name);
    assert.equal(scope?.assessment?.disposition, 'advisory-drift', name);
    assert.equal(scope?.assessment?.estimatedEffort, effort, name);
    assert.equal(scope?.assessment?.correctionApplied, corrected, name);
    assert.equal(scope?.assessment?.actualCanonicalPathCount, actual, name);
    assert.equal(
      r.h.calls.some(
        (call) => call.kind === 'gh' && call.args.includes('edit'),
      ),
      false,
      `${name}: the issue body is never written`,
    );
  }
});

test('advisory evidence (#5221): an added deliverable, a permissions path, and a safety path at the same count get the count-only disposition and a different checksum', () => {
  const listed = manyPaths(3);
  const assessments = new Map<string, ClaimedPushScopeAssessment | undefined>();
  for (const [name, changed] of [
    ['count only', manyPaths(5)],
    [
      'a genuine added deliverable',
      [...listed, 'src/scripts/new-deliverable.mts', 'docs/new.md'],
    ],
    [
      'a permissions change',
      [...listed, '.github/CODEOWNERS', '.github/workflows/ci.yml'],
    ],
    [
      'a safety change',
      [...listed, '.github/idd/config.json', 'src/scripts/claim-lock.mts'],
    ],
  ] as const) {
    const r = cliRun({ world: estimateWorld('S', 3, changed) });
    assert.equal(r.code, 0, name);
    assessments.set(name, r.report.steps[2]?.assessment);
  }
  const baseline = assessments.get('count only');
  assert.equal(baseline?.disposition, 'advisory-drift');
  const checksums = new Set<string | undefined>();
  for (const [name, assessment] of assessments) {
    assert.equal(assessment?.disposition, baseline?.disposition, name);
    assert.equal(
      assessment?.correctionApplied,
      baseline?.correctionApplied,
      name,
    );
    assert.equal(
      assessment?.actualCanonicalPathCount,
      baseline?.actualCanonicalPathCount,
      name,
    );
    checksums.add(assessment?.assessmentSha256);
  }
  assert.equal(
    checksums.size,
    assessments.size,
    'the checksum differs with the path names, yet the disposition does not: it binds bytes, not intent',
  );
});

test('advisory evidence (#5221): incomplete evidence refuses at D2, never advisory', () => {
  const unreadable = run({
    world: {
      [K.issueView]: result(1, '', 'gh: Could not resolve to an Issue'),
      [K.diff]: result(0, nulList(manyPaths(5))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(stepOf(unreadable, 'scope').status, 'failed');
  assert.equal(stepOf(unreadable, 'scope').assessment, undefined);
  assert.equal(unreadable.report.pushed, false);
  noPush(unreadable);
  assert.equal(unreadable.count(K.gate), 0);
});

test('advisory evidence (#5221): a lost claim refuses before the scope step reads any count', () => {
  const r = run({
    world: {
      ...estimateWorld('S', 3, manyPaths(5)),
      [K.assert]: result(
        1,
        claimJson(),
        'resume-claim-routing --assert: state=disputed',
      ),
    },
  });
  assertRefused(r, 'assert', NEXT.staleClaim, { exitStatus: 1 });
  assert.equal(stepOf(r, 'scope').status, 'skipped');
  assert.equal(r.count(K.audit), 0);
});

test('advisory evidence (#5221): advisory drift does not waive a validation gate that cannot finish', () => {
  const failing = run({
    world: { ...estimateWorld('M', 8, manyPaths(9)), [K.gate]: result(1) },
  });
  assert.equal(stepOf(failing, 'scope').status, 'passed');
  assert.equal(
    stepOf(failing, 'scope').assessment?.disposition,
    'advisory-drift',
  );
  assertRefused(failing, 'gate', NEXT.fixThenRerun, { exitStatus: 1 });
  const passing = run({ world: estimateWorld('M', 8, manyPaths(9)) });
  assert.equal(
    passing.report.pushed,
    true,
    'the same drift pushes once the gate passes',
  );
});

test('advisory evidence (#5221): a stale expected checksum refuses, and a matching one only repeats the bytes it was computed from', () => {
  const dry = cliRun({ world: estimateWorld('S', 3, manyPaths(5)) });
  const sha = dry.report.steps[2]?.assessment?.assessmentSha256;
  assert.match(sha ?? '', /^[0-9a-f]{64}$/u);
  const stale = run({
    input: { expectedScopeSha256: sha ?? '' },
    world: estimateWorld('S', 3, [...manyPaths(5), 'docs/new.md']),
  });
  assertRefused(stale, 'scope', SCOPE_NEXT.assessmentChanged);
  const matching = run({
    input: { expectedScopeSha256: sha ?? '' },
    world: estimateWorld('S', 3, manyPaths(5)),
  });
  assert.equal(matching.report.pushed, true);
  assert.equal(
    stepOf(matching, 'scope').assessment?.assessmentSha256,
    sha,
    'anyone can recompute the checksum from public inputs, so it shows the same bytes and not the same intent',
  );
});

test('advisory evidence (#5221): plan-like text that copies every identifier does not turn a refusing case into advisory drift', () => {
  const forgedPlan = [
    'Plan for issue 4375, claim claim-id-4375, agent codex-12345678.',
    `Branch ${BRANCH}, head ${HEAD}, effort M, nine canonical paths.`,
    'Verdict: the same intent and a count-only difference.',
  ].join('\n');
  const world = (body: string): Record<string, Responses> => ({
    [K.issueView]: result(0, issueJson(body)),
    [K.diff]: result(0, nulList(manyPaths(9))),
    [K.audit]: realAudit,
  });
  const baseline = run({ world: world(issueBody([])) });
  assertRefused(baseline, 'scope', SCOPE_NEXT.overrun, { exitStatus: 1 });
  for (const [name, extra] of [
    ['a plan paragraph in the body', issueBody([], forgedPlan)],
    [
      'a plan paragraph and a copied checksum',
      issueBody([], `${forgedPlan}\nassessment ${'c'.repeat(64)}`),
    ],
  ] as const) {
    const r = run({
      input: { expectedScopeSha256: 'c'.repeat(64) },
      world: world(extra),
    });
    assertRefused(r, 'scope', SCOPE_NEXT.overrun, { exitStatus: 1 });
    assert.equal(
      stepOf(r, 'scope').assessment?.disposition,
      'not-assessed',
      name,
    );
    assert.equal(
      stepOf(r, 'scope').reason,
      stepOf(baseline, 'scope').reason,
      name,
    );
  }
});

test('L, absent, malformed, and unverifiable footers are not assessed and never relabeled as measured drift', () => {
  const lBody = issueBodyWithEffort('L', []);
  const noMarker = issueBodyWithEffort('M', []).replace(
    /\n_Effort:[\s\S]*$/u,
    '\n',
  );
  const malformed = issueBodyWithEffort('M', []).replace(
    '<!-- idd-skill-effort: M -->',
    '<!-- idd-skill-effort: XL -->',
  );
  for (const [name, body] of [
    ['L', lBody],
    ['absent', noMarker],
    ['malformed', malformed],
  ] as const) {
    const r = cliRun({
      world: {
        [K.issueView]: result(0, issueJson(body)),
        [K.diff]: result(0, nulList(manyPaths(12))),
        [K.audit]: realAudit,
      },
    });
    const scope = r.report.steps[2];
    assert.equal(r.code, 0, name);
    assert.equal(scope?.status, 'passed', name);
    assert.equal(scope?.assessment?.disposition, 'not-assessed', name);
    assert.doesNotMatch(scope?.reason ?? '', /advisory estimate drift/u, name);
  }
  const unavailable = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList(manyPaths(2))),
      [K.audit]: auditResult(
        'pass',
        'effort S within the limit',
        0,
        'unavailable',
      ),
    },
  });
  assert.equal(
    unavailable.report.steps[2]?.assessment?.disposition,
    'not-assessed',
  );
});

test('numerical drift above eight never overrides unusable effort evidence', () => {
  const coherentM = issueBodyWithEffort('M', []);
  const coherentS = issueBodyWithEffort('S', []);
  const cases = [
    {
      name: 'identical duplicate markers',
      body: coherentS.replace(
        '<!-- idd-skill-effort: S -->',
        '<!-- idd-skill-effort: S -->\n\n<!-- idd-skill-effort: S -->',
      ),
    },
    {
      name: 'visible footer disagrees with the marker',
      body: coherentM.replace('_Effort: M', '_Effort: S'),
    },
    {
      name: 'no visible footer line',
      body: coherentM.replace(/_Effort: M[^\n]*\n\n/u, ''),
    },
    {
      name: 'footer example only inside masked code',
      body: coherentM
        .replace(/_Effort: M[^\n]*\n\n/u, '')
        .replace(
          '<!-- idd-skill-effort: M -->',
          '```md\n_Effort: M -- quoted example._\n```\n\n<!-- idd-skill-effort: M -->',
        ),
    },
    { name: 'default body with only a hidden marker', body: DEFAULT_BODY },
  ];
  for (const scenario of cases) {
    const r = cliRun({
      world: {
        [K.issueView]: result(0, issueJson(scenario.body)),
        [K.diff]: result(0, nulList(manyPaths(12))),
        [K.audit]: realAudit,
      },
    });
    const scope = r.report.steps[2];
    assert.equal(scope?.status, 'failed', scenario.name);
    assert.equal(scope?.nextAction, SCOPE_NEXT.overrun, scenario.name);
    assert.equal(scope?.assessment?.disposition, 'not-assessed', scenario.name);
    assert.match(scope?.reason ?? '', /no numerical advisory applies/u);
    assert.equal(r.h.count(K.gate), 0);
  }
});

test('a failed finding that no candidate count explains is not advisory', () => {
  const r = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('M', []))),
      [K.diff]: result(0, nulList(manyPaths(2))),
      [K.audit]: forceEffortFindingFailure,
    },
  });
  const scope = r.report.steps[2];
  assert.equal(r.code, 1);
  assert.equal(scope?.status, 'failed');
  assert.equal(scope?.assessment?.disposition, 'not-assessed');
  assert.match(scope?.reason ?? '', /not explained by a candidate count/u);
});

test('an unreadable path or body shape blocks even when the count is advisory', () => {
  const backtick = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('M', []))),
      [K.diff]: result(
        0,
        nulList([...manyPaths(11), 'src/with\u0060tick.mts']),
      ),
      [K.audit]: realAudit,
    },
  });
  assert.equal(backtick.report.steps[2]?.status, 'failed');
  assert.equal(backtick.report.steps[2]?.nextAction, NEXT.stopAndReport);
  assert.equal(backtick.h.count(K.audit), 0);

  const noHeading = cliRun({
    world: {
      [K.issueView]: result(
        0,
        issueJson('Only one line, no heading\n<!-- idd-skill-effort: M -->\n'),
      ),
      [K.diff]: result(0, nulList(manyPaths(12))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(noHeading.report.steps[2]?.status, 'failed');
  assert.equal(noHeading.h.count(K.audit), 0);

  const missingFinding = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('M', []))),
      [K.diff]: result(0, nulList(manyPaths(12))),
      [K.audit]: result(1, `${JSON.stringify({ findings: [] })}\n`),
    },
  });
  assert.equal(missingFinding.report.steps[2]?.status, 'failed');
  assert.equal(missingFinding.report.steps[2]?.nextAction, NEXT.stopAndReport);
});

test('advisory drift still stops at a failing gate, a lost claim, and a changed scope', () => {
  const body = issueBodyWithEffort('M', []);
  const world = {
    [K.issueView]: result(0, issueJson(body)),
    [K.diff]: result(0, nulList(manyPaths(12))),
    [K.audit]: realAudit,
  };
  const failingGate = run({ world: { ...world, [K.gate]: result(1) } });
  assert.equal(stepOf(failingGate, 'scope').status, 'passed');
  assertRefused(failingGate, 'gate', NEXT.fixThenRerun, { exitStatus: 1 });

  const lostAtAssert = run({
    world: { ...world, [K.assert]: result(1, claimJson(), 'claim lost') },
  });
  assertRefused(lostAtAssert, 'assert', NEXT.staleClaim, { exitStatus: 1 });
  assert.equal(lostAtAssert.count(K.issueView), 0);

  const lostAtReassert = run({
    world: {
      ...world,
      [K.assert]: [result(0, claimJson()), result(1, claimJson(), 'lost')],
    },
  });
  assertRefused(lostAtReassert, 'reassert', NEXT.staleClaim, { exitStatus: 1 });

  // The report identity is optional for advisory drift, but a SHA passed must
  // match before the gate and again after it, and a changed scope refuses.
  const dry = cliRun({ world });
  const sha = dry.report.steps[2]?.assessment?.assessmentSha256;
  assert.ok(sha);
  const wrong = run({
    input: { expectedScopeSha256: 'a'.repeat(64) },
    world,
  });
  assertRefused(wrong, 'scope', SCOPE_NEXT.assessmentChanged, {
    exitStatus: 0,
  });
  const matching = run({ input: { expectedScopeSha256: sha }, world });
  assert.equal(matching.report.pushed, true);
  assert.equal(matching.count(K.issueView), 2, 'reassert reassesses scope');

  const changed = run({
    input: { expectedScopeSha256: sha },
    world: {
      ...world,
      [K.issueView]: [
        result(0, issueJson(body)),
        result(0, issueJson(`${body}Changed after the report.\n`)),
      ],
    },
  });
  assert.equal(stepOf(changed, 'reassert').status, 'failed');
  assert.match(stepOf(changed, 'reassert').reason, /scope assessment changed/u);
  assert.equal(changed.report.pushed, false);
  assert.equal(changed.count(K.pushNew), 0);

  const grown = run({
    input: { expectedScopeSha256: sha },
    world: {
      ...world,
      [K.diff]: [
        result(0, nulList(manyPaths(12))),
        result(0, nulList(manyPaths(13))),
      ],
    },
  });
  assert.equal(stepOf(grown, 'reassert').status, 'failed');
  assert.match(stepOf(grown, 'reassert').reason, /scope assessment changed/u);
  assert.equal(grown.report.pushed, false);
  assert.equal(grown.count(K.pushNew), 0);
});

test('a missing Candidate files section uses the existing leading canonical section', () => {
  const body = issueBodyWithEffort('S', [], '\n', false);
  const { code, report, h } = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(body)),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(code, 0);
  assert.equal(report.steps[2]?.assessment?.correctionApplied, true);
  assert.ok(
    auditInputs({ report, calls: h.calls, count: h.count })[1]?.startsWith(
      '## Candidate files\n\n',
    ),
  );
});

test('untracked paths join the actual canonical count used by S-to-M correction', () => {
  const untracked = 'src/scripts/untracked.mts';
  const { code, report } = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList(manyPaths(3))),
      [K.untracked]: result(0, nulList([untracked])),
      [K.audit]: realAudit,
    },
  });
  assert.equal(code, 0);
  assert.equal(report.steps[2]?.assessment?.actualCanonicalPathCount, 4);
  assert.ok(
    report.steps[2]?.assessment?.canonicalChangedPaths.includes(untracked),
  );
  assert.equal(report.steps[2]?.assessment?.correctionApplied, true);
});

test('each corrected M audit must pass and a scope change between report and push stops apply', () => {
  for (const failingAudit of [3, 4]) {
    let auditCount = 0;
    const r = run({
      input: { apply: false },
      world: {
        [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
        [K.diff]: result(0, nulList(manyPaths(4))),
        [K.audit]: (request) => {
          auditCount += 1;
          return auditCount === failingAudit
            ? forceEffortFindingFailure(request)
            : realAudit(request);
        },
      },
    });
    assert.equal(stepOf(r, 'scope').status, 'failed');
    assert.equal(stepOf(r, 'scope').assessment?.correctionApplied, false);
    assert.equal(r.count(K.gate), 0);
    noPush(r);
  }

  const body = issueBodyWithEffort('S', []);
  const dry = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(body)),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  const expected = dry.report.steps[2]?.assessment?.assessmentSha256;
  assert.ok(expected);
  const applied = run({
    input: { expectedScopeSha256: expected },
    world: {
      [K.issueView]: result(0, issueJson(body)),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(stepOf(applied, 'scope').status, 'passed');
  assert.equal(stepOf(applied, 'scope').assessment?.assessmentSha256, expected);
  assert.equal(applied.report.pushed, true);

  const changed = `${body}Changed after the report.\n`;
  const stale = run({
    input: { expectedScopeSha256: expected },
    world: {
      [K.issueView]: [
        result(0, issueJson(body)),
        result(0, issueJson(changed)),
      ],
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(stepOf(stale, 'reassert').status, 'failed');
  assert.equal(stale.report.pushed, false);
  assert.equal(stale.count(K.pushNew), 0);
  assert.match(stepOf(stale, 'reassert').reason, /scope assessment changed/u);
});

test('apply of a corrected scope requires the report assessment SHA-256', () => {
  const r = run({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(stepOf(r, 'scope').status, 'failed');
  assert.match(stepOf(r, 'scope').reason, /requires --expected-scope-sha256/u);
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('an unavailable corrected M audit fails closed before gate or push', () => {
  let auditCount = 0;
  const r = run({
    world: {
      [K.issueView]: result(0, issueJson(issueBodyWithEffort('S', []))),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: (request) => {
        auditCount += 1;
        return auditCount === 3 ? CANNOT_START : realAudit(request);
      },
    },
  });
  assert.equal(stepOf(r, 'scope').status, 'failed');
  assert.equal(stepOf(r, 'scope').nextAction, NEXT.helperInstallation);
  assert.equal(r.count(K.gate), 0);
  noPush(r);
});

test('correction range mapping preserves CRLF UTF-16 offsets and masked examples', () => {
  const ordinary = issueBodyWithEffort('S', [], '\r\n');
  const bodyWithMaskedExample = ordinary.replace(
    '_Effort: S -- author-estimated size; a soft autopilot selection tie-breaker only._\r\n\r\n<!-- idd-skill-effort: S -->',
    '```md\r\n_Effort: S -- quoted example._\r\n<!-- idd-skill-effort: S -->\r\n```\r\n\r\n_Effort: S -- author-estimated size; a soft autopilot selection tie-breaker only._\r\n\r\n<!-- idd-skill-effort: S -->',
  );
  const body = bodyWithMaskedExample.replace(
    '\r\n\r\n_Effort: S -- author-estimated size;',
    '\r\n\r\nUTF-16 boundary note 🧭.\r\n\r\n_Effort: S -- author-estimated size;',
  );
  const { code, report, h } = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(body)),
      [K.diff]: result(0, nulList(manyPaths(4))),
      [K.audit]: realAudit,
    },
  });
  const inputs = auditInputs({ report, calls: h.calls, count: h.count });
  const visible = body.lastIndexOf('_Effort: S') + '_Effort: '.length;
  const marker =
    body.lastIndexOf('idd-skill-effort: S') + 'idd-skill-effort: '.length;
  assert.ok(body.indexOf('🧭') < visible);
  assert.ok(body.indexOf('🧭') < marker);
  const expected =
    body.slice(0, visible) +
    'M' +
    body.slice(visible + 1, marker) +
    'M' +
    body.slice(marker + 1);
  assert.equal(code, 0);
  assert.equal(report.steps[2]?.assessment?.correctionApplied, true);
  assert.equal(inputs[2], expected);
  assert.ok(
    inputs[2]?.includes(
      '```md\r\n_Effort: S -- quoted example._\r\n<!-- idd-skill-effort: S -->',
    ),
  );
  assert.ok(inputs[2]?.includes('_Effort: M -- author-estimated size;'));
  assert.equal(body.includes('_Effort: S -- author-estimated size;'), true);
});

test('identical, conflicting, valueless, mismatched, and masked-only footer inputs do not receive correction', () => {
  const coherent = issueBodyWithEffort('S', []);
  const cases = [
    {
      name: 'identical duplicate',
      body: coherent.replace(
        '<!-- idd-skill-effort: S -->',
        '<!-- idd-skill-effort: S -->\n\n<!-- idd-skill-effort: S -->',
      ),
      shouldFail: true,
    },
    {
      name: 'conflicting duplicate',
      body: coherent.replace(
        '<!-- idd-skill-effort: S -->',
        '<!-- idd-skill-effort: S -->\n\n<!-- idd-skill-effort: M -->',
      ),
      shouldFail: false,
    },
    {
      name: 'valueless duplicate',
      body: coherent.replace(
        '<!-- idd-skill-effort: S -->',
        '<!-- idd-skill-effort: S -->\n\n<!-- idd-skill-effort: -->',
      ),
      shouldFail: true,
    },
    {
      name: 'visible mismatch',
      body: coherent.replace('_Effort: S', '_Effort: M'),
      shouldFail: true,
    },
    {
      name: 'visible example only in masked code',
      body: coherent
        .replace(
          '_Effort: S -- author-estimated size; a soft autopilot selection tie-breaker only._\n\n',
          '',
        )
        .replace(
          '<!-- idd-skill-effort: S -->',
          '```md\n_Effort: S -- quoted example._\n```\n\n<!-- idd-skill-effort: S -->',
        ),
      shouldFail: true,
    },
  ] as const;
  for (const scenario of cases) {
    const r = cliRun({
      world: {
        [K.issueView]: result(0, issueJson(scenario.body)),
        [K.diff]: result(0, nulList(manyPaths(4))),
        [K.audit]: realAudit,
      },
    });
    assert.equal(
      r.report.steps[2]?.assessment?.correctionApplied,
      false,
      scenario.name,
    );
    assert.equal(
      r.report.steps[2]?.status === 'failed',
      scenario.shouldFail,
      scenario.name,
    );
    assert.equal(r.h.count(K.audit), 2, scenario.name);
  }

  const duplicateWithinLimit = cliRun({
    world: {
      [K.issueView]: result(0, issueJson(cases[0].body)),
      [K.diff]: result(0, nulList(manyPaths(2))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(duplicateWithinLimit.code, 0);
  assert.equal(duplicateWithinLimit.report.steps[2]?.status, 'passed');
  assert.equal(
    duplicateWithinLimit.report.steps[2]?.assessment?.correctionApplied,
    false,
  );
  assert.equal(
    duplicateWithinLimit.report.steps[2]?.assessment?.originalIssueBodyAudit
      .visibleLineAgreement,
    'fail',
  );

  const missing = issueBodyWithEffort('M', []);
  const missingMarker = cliRun({
    world: {
      [K.issueView]: result(
        0,
        issueJson(missing.replace(/\n_Effort:[\s\S]*$/u, '\n')),
      ),
      [K.diff]: result(0, nulList(manyPaths(9))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(
    missingMarker.report.steps[2]?.assessment?.correctionApplied,
    false,
  );
  assert.equal(
    missingMarker.report.steps[2]?.assessment?.estimatedEffort,
    null,
  );
});

test('a scope failure with --apply sends no gate or push request', () => {
  const r = run({
    world: { [K.diff]: result(0, nulList(manyPaths(9))), [K.audit]: realAudit },
  });
  assertRefused(r, 'scope', SCOPE_NEXT.overrun, { exitStatus: 1 });
  assert.equal(r.count(K.gate), 0);
  assert.equal(r.count(K.status), 0);
  assert.equal(r.count(K.assert), 1);
  noPush(r);
});

test('a passing scope with --apply runs scope, gate, reassert, and push in order', () => {
  const r = run({ world: { [K.audit]: realAudit } });
  assert.equal(stepOf(r, 'scope').status, 'passed');
  assert.equal(r.report.pushed, true);
  const keys = r.calls.map(keyOf);
  const lastAudit = keys.lastIndexOf(K.audit);
  const gate = keys.indexOf(K.gate);
  const reassert = keys.lastIndexOf(K.assert);
  const push = keys.indexOf(K.pushNew);
  assert.ok(keys.indexOf(K.audit) > keys.indexOf(K.current));
  assert.ok(lastAudit < gate, 'scope before the gate');
  assert.ok(gate < reassert, 'gate before the reassert');
  assert.ok(reassert < push, 'reassert before the push');
  const asserts = r.calls.filter(
    (call) =>
      call.kind === 'helper' && call.script === 'resume-claim-routing.mjs',
  );
  assert.equal(asserts.length, 2);
  for (const call of asserts) {
    assert.ok(call.kind === 'helper');
    assert.equal(argValue(call.args, '--agent-id'), AGENT_ID);
  }
  const pushes = r.calls.filter(
    (call) => call.kind === 'git' && call.args[0] === 'push',
  );
  assert.equal(pushes.length, 1);
  for (const call of pushes) {
    assert.ok(
      call.kind === 'git' &&
        call.args.every((arg) => !/^-f$|force/iu.test(arg)),
    );
  }
});

test('the production runner passes stdin to the built audit', () => {
  const over = runProductionCommand({
    kind: 'helper',
    script: AUDIT_SCRIPT,
    args: [
      '--shape',
      'child',
      '--stdin',
      '--marker-prefix',
      'idd-skill',
      '--title',
      ISSUE_TITLE,
    ],
    cwd: makeScratch(),
    stdin: issueBody(manyPaths(9)),
  });
  assert.equal(over.status, 1, over.stderr);
  const report = JSON.parse(over.stdout) as {
    findings: { id: string; result: string; detail: string }[];
  };
  const finding = report.findings.find((entry) => entry.id === EFFORT_FINDING);
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /effort M with 9 candidate files/u);
});

test('the second run reads the effort marker as the first run does', () => {
  const cases: [string, string, string][] = [
    [
      'a marker split over lines',
      bodyWithMarker('<!--\n  idd-skill-effort: M\n-->'),
      'effort M with 9 candidate files exceeds',
    ],
    [
      'a marker in a fenced example',
      bodyWithMarker('```markdown\n<!-- idd-skill-effort: M -->\n```'),
      'not applicable: no coherent effort marker',
    ],
    [
      'a bullet-form marker',
      bodyWithMarker('- <!-- idd-skill-effort: M -->'),
      'effort M with 9 candidate files exceeds',
    ],
  ];
  for (const [label, body, expected] of cases) {
    const outputs: string[] = [];
    const r = run({
      input: { apply: false },
      world: {
        [K.issueView]: result(0, issueJson(body)),
        [K.diff]: result(0, nulList(manyPaths(9))),
        [K.audit]: (request) => {
          const answer = realAudit(request);
          outputs.push(answer.stdout);
          return answer;
        },
      },
    });
    const inputs = auditInputs(r);
    assert.equal(inputs[0], body, label);
    assert.ok(inputs[1]?.endsWith(body), `${label}: the copy keeps the body`);
    assert.equal(outputs.length, 2, label);
    // The issue body lists one path, so only the reading of the marker is
    // compared between the runs; the count differs by design.
    const first = effortReading(outputs[0] ?? '');
    const second = effortReading(outputs[1] ?? '');
    assert.equal(
      first.startsWith('not applicable'),
      second.startsWith('not applicable'),
      label,
    );
    assert.ok(second.startsWith(expected), `${label}: ${second}`);
    assert.equal(
      stepOf(r, 'scope').status,
      expected.startsWith('not applicable') ? 'passed' : 'failed',
      label,
    );
  }
});

test('a read-back that differs from the canonical section gives no verdict', () => {
  const r = run({
    parseCandidates: (body) =>
      body.includes('## Background')
        ? ['other/path.mts']
        : parseCandidateFiles(body),
  });
  assertRefused(r, 'scope', NEXT.stopAndReport, { exitStatus: null });
  assert.match(stepOf(r, 'scope').reason, /does not parse to exactly/u);
  assert.equal(r.count(K.audit), 0);
});

test('a body with no heading after its first line is refused before either run', () => {
  for (const body of [
    'Plain text only.\n<!-- idd-skill-effort: M -->\n',
    '## Only a first-line heading\n\nText.\n<!-- idd-skill-effort: M -->\n',
    'Text.\n\n```markdown\n## Candidate files\n```\n',
  ]) {
    const r = run({ world: { [K.issueView]: result(0, issueJson(body)) } });
    assertRefused(r, 'scope', NEXT.stopAndReport, { exitStatus: 0 });
    assert.match(stepOf(r, 'scope').reason, /no heading after its first line/u);
    assert.equal(r.count(K.audit), 0, body);
  }
});

test('a canonical path a bullet cannot carry is refused before either run', () => {
  for (const path of [
    'src/a`b.mts',
    'src/a\nb.mts',
    'src/a\rb.mts',
    'src/a\uFFFDb.mts',
  ]) {
    const r = run({
      world: {
        [K.diff]: result(0, nulList(['src/scripts/claimed-push.mts', path])),
      },
    });
    assertRefused(r, 'scope', NEXT.stopAndReport, { exitStatus: 0 });
    assert.ok(
      stepOf(r, 'scope').reason.includes(JSON.stringify(path)),
      stepOf(r, 'scope').reason,
    );
    assert.equal(r.count(K.audit), 0);
  }
});

test('a Setext heading after the first line counts as a heading', () => {
  for (const [label, body, refused] of [
    ['setext h2', 'Text.\n\nBackground\n----------\n\nMore text.\n', false],
    ['setext h1', 'Text.\n\nBackground\n==========\n\nMore text.\n', false],
    ['thematic break', 'Text.\n\n---\n\nMore text.\n', true],
    ['list item over a rule', 'Text.\n\n- item\n---\n', true],
    ['first-line setext', 'Background\n---\n\nMore text.\n', true],
  ] as const) {
    const r = run({
      input: { apply: false },
      world: { [K.issueView]: result(0, issueJson(body)) },
    });
    if (refused) {
      assertRefused(r, 'scope', NEXT.stopAndReport, { exitStatus: 0 });
      assert.equal(r.count(K.audit), 0, label);
    } else {
      assert.equal(stepOf(r, 'scope').status, 'passed', label);
      assert.equal(r.count(K.audit), 2, label);
    }
  }
});

test('a body with a Split out of line passes the second run over the limit', () => {
  const r = run({
    input: { apply: false },
    world: {
      [K.issueView]: result(
        0,
        issueJson(
          issueBody(['src/scripts/claimed-push.mts'], 'Split out of #4375'),
        ),
      ),
      [K.diff]: result(0, nulList(manyPaths(9))),
      [K.audit]: realAudit,
    },
  });
  assert.equal(stepOf(r, 'scope').status, 'passed');
  assert.match(stepOf(r, 'scope').reason, /provenance line exempts it/u);
  assert.ok(auditInputs(r)[1]?.includes('Split out of #4375'));
});

test('an audit that exits 1 with a passing finding still passes', () => {
  const r = run({
    input: { apply: false },
    world: { [K.audit]: auditResult('pass', 'effort M within', 1) },
  });
  const scope = stepOf(r, 'scope');
  assert.equal(scope.status, 'passed');
  assert.equal(scope.exitStatus, 0);
  assert.match(scope.reason, /effort M within/u);
});

test('every failed scope input or run refuses with a next action', () => {
  const cases: [string, Scenario, string, number | null][] = [
    [
      'issue read',
      { world: { [K.issueView]: result(1, '', 'HTTP 404: Not Found') } },
      NEXT.stopAndReport,
      1,
    ],
    [
      'issue read that cannot start',
      { world: { [K.issueView]: CANNOT_START } },
      NEXT.helperInstallation,
      null,
    ],
    [
      'issue read refused by GitHub API load control',
      {
        world: {
          [K.issueView]: result(null, '', '', {
            error: 'github api load control: busy',
            notDispatched: true,
          }),
        },
      },
      NEXT.stopAndReport,
      null,
    ],
    [
      'default-branch read refused by GitHub API load control',
      {
        world: {
          [K.repoView]: result(null, '', '', {
            error: 'github api load control: cooldown',
            notDispatched: true,
          }),
        },
      },
      NEXT.stopAndReport,
      null,
    ],
    [
      'issue output',
      { world: { [K.issueView]: result(0, 'not json') } },
      NEXT.stopAndReport,
      0,
    ],
    [
      'empty title',
      { world: { [K.issueView]: result(0, issueJson(DEFAULT_BODY, '  ')) } },
      NEXT.stopAndReport,
      0,
    ],
    [
      'empty body',
      { world: { [K.issueView]: result(0, issueJson(' \n')) } },
      NEXT.stopAndReport,
      0,
    ],
    [
      'empty canonical set',
      { world: { [K.diff]: result(0, ''), [K.untracked]: result(0, '') } },
      NEXT.stopAndReport,
      0,
    ],
    [
      'missing merge base',
      { world: { [K.mergeBase]: result(1, '', '') } },
      NEXT.readGitError,
      1,
    ],
    [
      'base missing from origin',
      { world: { [K.lsRemote]: result(0, '') } },
      NEXT.stopAndReport,
      0,
    ],
    [
      'missing remote-tracking ref',
      { world: { [K.tracking]: result(1, '') } },
      SCOPE_NEXT.staleBase(BASE),
      1,
    ],
    [
      'diff read',
      { world: { [K.diff]: result(128, '', 'fatal: bad revision') } },
      NEXT.readGitError,
      128,
    ],
    [
      'audit that cannot start',
      { world: { [K.audit]: CANNOT_START } },
      NEXT.helperInstallation,
      null,
    ],
    [
      'audit killed by a signal',
      { world: { [K.audit]: KILLED } },
      NEXT.stopAndReport,
      null,
    ],
    [
      'audit output that is not JSON',
      { world: { [K.audit]: result(1, 'not json') } },
      NEXT.stopAndReport,
      1,
    ],
    [
      'audit output that is an array',
      { world: { [K.audit]: result(1, '[]') } },
      NEXT.stopAndReport,
      1,
    ],
    [
      'audit output without a findings array',
      { world: { [K.audit]: result(0, '{"findings":{}}') } },
      NEXT.stopAndReport,
      0,
    ],
    [
      'audit output without the finding',
      {
        world: {
          [K.audit]: result(
            1,
            JSON.stringify({
              findings: [{ id: 'other', result: 'fail', detail: 'x' }],
            }),
          ),
        },
      },
      NEXT.stopAndReport,
      1,
    ],
  ];
  for (const [label, scenario, nextAction, exitStatus] of cases) {
    const r = run(scenario);
    const scope = stepOf(r, 'scope');
    assert.equal(scope.status, 'failed', label);
    assert.equal(scope.nextAction, nextAction, label);
    assert.equal(scope.exitStatus, exitStatus, label);
    assert.equal(r.count(K.gate), 0, label);
    noPush(r);
  }
});

test('a stale base names both SHAs and the fetch next action', () => {
  // Behind, ahead, or diverged: any mismatch refuses before the branch point
  // is read, whatever the audits would say, because a ref ahead of origin
  // after a force-push would hide paths from the diff.
  for (const audit of [realAudit, auditResult('pass')]) {
    for (const diff of [manyPaths(9), manyPaths(1)]) {
      const stale = run({
        input: { apply: false },
        world: {
          [K.tracking]: result(0, `${STALE_SHA}\n`),
          [K.diff]: result(0, nulList(diff)),
          [K.audit]: audit,
        },
      });
      assertRefused(stale, 'scope', SCOPE_NEXT.staleBase(BASE), {
        exitStatus: 0,
      });
      assert.match(stepOf(stale, 'scope').reason, new RegExp(BASE_SHA, 'u'));
      assert.match(stepOf(stale, 'scope').reason, new RegExp(STALE_SHA, 'u'));
      assert.equal(stale.count(K.mergeBase), 0);
      assert.equal(stale.count(K.audit), 0);
    }
  }

  const fresh = run({
    world: { [K.diff]: result(0, nulList(manyPaths(9))), [K.audit]: realAudit },
  });
  assertRefused(fresh, 'scope', SCOPE_NEXT.overrun, { exitStatus: 1 });
  assert.doesNotMatch(stepOf(fresh, 'scope').reason, /stale/u);

  const missing = run({ world: { [K.tracking]: result(1, '') } });
  assertRefused(missing, 'scope', SCOPE_NEXT.staleBase(BASE), {
    exitStatus: 1,
  });
  assert.match(stepOf(missing, 'scope').reason, new RegExp(BASE_SHA, 'u'));
  assert.match(stepOf(missing, 'scope').reason, /missing/u);
  assert.equal(missing.count(K.mergeBase), 0);
});

test('a body without a coherent S or M marker passes with the audit detail', () => {
  for (const [marker, detail] of [
    ['', 'not applicable: no coherent effort marker'],
    [
      '<!-- idd-skill-effort: L -->',
      'not applicable: effort L is not checked by this rule',
    ],
  ] as const) {
    const r = run({
      input: { apply: false },
      world: {
        [K.issueView]: result(0, issueJson(bodyWithMarker(marker))),
        [K.diff]: result(0, nulList(manyPaths(12))),
        [K.audit]: realAudit,
      },
    });
    const scope = stepOf(r, 'scope');
    assert.equal(scope.status, 'passed', marker);
    assert.ok(scope.reason.includes(detail), scope.reason);
  }
});

test('the marker prefix is the trimmed policy value or the default', () => {
  const prefixes = (policy: unknown): string[] =>
    run({ input: { apply: false }, policy: { ok: true, policy } })
      .calls.filter(
        (call) => call.kind === 'helper' && call.script === AUDIT_SCRIPT,
      )
      .map((call) =>
        call.kind === 'helper'
          ? (argValue(call.args, '--marker-prefix') ?? '')
          : '',
      );
  assert.deepEqual(prefixes(null), ['idd-skill', 'idd-skill']);
  assert.deepEqual(prefixes({}), ['idd-skill', 'idd-skill']);
  assert.deepEqual(prefixes({ markerPrefix: '' }), ['idd-skill', 'idd-skill']);
  assert.deepEqual(prefixes({ markerPrefix: 7 }), ['idd-skill', 'idd-skill']);
  assert.deepEqual(prefixes({ markerPrefix: '  custom  ' }), [
    'custom',
    'custom',
  ]);
});

test('the audits run in the primary checkout and the gh reads in the worktree', () => {
  const r = run({ input: { apply: false } });
  const audits = r.calls.filter(
    (call) => call.kind === 'helper' && call.script === AUDIT_SCRIPT,
  );
  assert.equal(audits.length, 2);
  for (const call of audits) {
    assert.equal(call.cwd, PRIMARY);
    assert.ok(call.kind === 'helper');
    assert.deepEqual(call.args, [
      '--shape',
      'child',
      '--stdin',
      '--marker-prefix',
      'idd-skill',
      '--title',
      ISSUE_TITLE,
    ]);
  }
  const [first, second] = auditInputs(r);
  assert.equal(first, DEFAULT_BODY);
  assert.equal(
    second,
    `## Candidate files\n\n- \`src/scripts/claimed-push.mts\`\n- \`tests/claimed-push.test.mts\`\n\n${DEFAULT_BODY}`,
  );
  const ghCalls = r.calls.filter((call) => call.kind === 'gh');
  assert.equal(ghCalls.length, 2);
  for (const call of ghCalls) {
    assert.equal(call.cwd, WORKTREE);
  }
});

test('the base comes from the policy or, when absent, the live default branch', () => {
  // A null policy and a policy without developmentBranch both read the live default.
  for (const policy of [null, {}]) {
    const r = run({ input: { apply: false }, policy: { ok: true, policy } });
    assert.equal(r.count(K.repoView), 1);
    assert.equal(stepOf(r, 'scope').status, 'passed');
  }

  const develop = {
    [`git ls-remote --heads origin develop`]: result(
      0,
      `${BASE_SHA}\trefs/heads/develop\n`,
    ),
    'git rev-parse --verify --quiet refs/remotes/origin/develop': result(
      0,
      `${BASE_SHA}\n`,
    ),
    'git merge-base refs/remotes/origin/develop HEAD': result(
      0,
      `${BRANCH_POINT}\n`,
    ),
  };
  const configured = run({
    input: { apply: false },
    policy: { ok: true, policy: { developmentBranch: 'develop' } },
    world: develop,
  });
  assert.equal(configured.count(K.repoView), 0);
  assert.equal(stepOf(configured, 'scope').status, 'passed');

  const missing = run({
    policy: { ok: true, policy: { developmentBranch: 'develop' } },
    world: {
      ...develop,
      'git ls-remote --heads origin develop': result(
        0,
        `${BASE_SHA}\trefs/heads/feature/develop\n`,
      ),
    },
  });
  assertRefused(missing, 'scope', NEXT.stopAndReport, { exitStatus: 0 });
  assert.match(stepOf(missing, 'scope').reason, /has no branch develop/u);

  for (const value of ['refs/heads/main', '-main', 'bad name', 42]) {
    const malformed = run({
      policy: { ok: true, policy: { developmentBranch: value } },
    });
    assertRefused(malformed, 'scope', NEXT.stopAndReport, { exitStatus: null });
    assert.equal(malformed.count(K.repoView), 0);
    assert.equal(malformed.count(K.lsRemote), 0);
  }

  for (const live of ['-main', 'main branch', '']) {
    const unsafe = run({ world: { [K.repoView]: result(0, `${live}\n`) } });
    assertRefused(unsafe, 'scope', NEXT.stopAndReport, { exitStatus: 0 });
    assert.equal(unsafe.count(K.lsRemote), 0);
  }
});

test('an unreadable policy refuses the scope step before any read', () => {
  const r = run({
    policy: { ok: false, reason: 'the repository policy is unreadable' },
  });
  assertRefused(r, 'scope', NEXT.stopAndReport, { exitStatus: null });
  assert.match(stepOf(r, 'scope').reason, /unreadable/u);
  assert.equal(r.count(K.issueView), 0);
});

test('readBaseText reports absent, present, and error through the runner', () => {
  const calls: CommandRequest[] = [];
  const answers: Record<string, CommandResult> = {
    'ls-tree -z bp -- :(literal)absent.md': result(0, ''),
    'ls-tree -z bp -- :(literal)file.mjs': result(
      0,
      `100644 blob ${HEAD}\tfile.mjs\0`,
    ),
    'show bp:file.mjs': result(0, '// idd-generated-from: src/file.mts\n'),
    'ls-tree -z bp -- :(literal)broken.md': result(
      128,
      '',
      'fatal: not a tree object',
    ),
    'ls-tree -z bp -- :(literal)unreadable-blob.md': result(
      0,
      `100644 blob ${HEAD}\tunreadable-blob.md\0`,
    ),
    'show bp:unreadable-blob.md': result(128, '', 'fatal: bad object'),
    'ls-tree -z bp -- :(literal)module': result(
      0,
      `160000 commit ${HEAD}\tmodule\0`,
    ),
  };
  const reader = makeBaseTextReader((request) => {
    calls.push(request);
    assert.ok(request.kind === 'git');
    assert.equal(request.cwd, WORKTREE);
    const answer = answers[request.args.join(' ')];
    assert.ok(answer, request.args.join(' '));
    return answer;
  });
  assert.deepEqual(reader(WORKTREE, 'bp', 'absent.md'), { status: 'absent' });
  assert.deepEqual(reader(WORKTREE, 'bp', 'file.mjs'), {
    status: 'present',
    text: '// idd-generated-from: src/file.mts\n',
  });
  assert.equal(reader(WORKTREE, 'bp', 'broken.md').status, 'error');
  assert.equal(reader(WORKTREE, 'bp', 'unreadable-blob.md').status, 'error');
  assert.deepEqual(reader(WORKTREE, 'bp', 'module'), {
    status: 'present',
    text: '',
  });
  assert.equal(
    calls.filter((call) => call.kind === 'git' && call.args[0] === 'show')
      .length,
    2,
  );

  const failing = run({
    baseFiles: {
      'tests/claimed-push.test.mts': {
        status: 'error',
        reason: 'git show failed',
      },
    },
  });
  assertRefused(failing, 'scope', NEXT.readGitError, { exitStatus: null });
  assert.match(stepOf(failing, 'scope').reason, /git show failed/u);
});

test('generated copies and generated manifest targets are excluded', () => {
  const manifest = JSON.stringify({
    syncPairs: [
      {
        source: 'idd-template/docs/idd-helper-scripts.md',
        target: 'docs/idd-helper-scripts.md',
        mode: 'exact',
      },
    ],
  });
  const present = (text: string): BaseTextRead => ({ status: 'present', text });
  const changed = [
    'scripts/claimed-push.mjs',
    'scripts/new-helper.mjs',
    'docs/idd-helper-scripts.md',
    'src/scripts/claimed-push.mts',
    'old/deleted.md',
    'old/deleted-generated.mjs',
    'docs/late-banner.md',
  ];
  const baseFiles: Record<string, BaseTextRead> = {
    'audit/sync-manifest.json': present(manifest),
    'scripts/claimed-push.mjs': present(
      '#!/usr/bin/env node\n// idd-generated-from: src/scripts/claimed-push.mts\n',
    ),
    'docs/idd-helper-scripts.md': present('# Helper scripts\n'),
    'src/scripts/claimed-push.mts': present(
      '#!/usr/bin/env node\n// idd-generated-from: src/scripts/claimed-push.mts\n',
    ),
    'old/deleted.md': present('# Deleted\n'),
    'old/deleted-generated.mjs': present(
      '// idd-generated-from: src/scripts/old.mts\n',
    ),
    // A banner-shaped example past the first 200 bytes is not a banner.
    'docs/late-banner.md': present(
      `# Layout\n\n${'x'.repeat(240)}\n\n// idd-generated-from: src/scripts/<name>.mts\n`,
    ),
  };
  const r = run({
    input: { apply: false },
    world: {
      [K.diff]: result(0, nulList(changed)),
      [K.untracked]: result(0, nulList(['notes/new.md'])),
    },
    baseFiles,
  });
  assert.equal(stepOf(r, 'scope').status, 'passed');
  assert.deepEqual(canonicalOf(auditInputs(r)[1] ?? ''), [
    'docs/late-banner.md',
    'notes/new.md',
    'old/deleted.md',
    'scripts/new-helper.mjs',
    'src/scripts/claimed-push.mts',
  ]);

  // Without a manifest at the branch point, nothing is a manifest target.
  const noManifest = { ...baseFiles };
  delete noManifest['audit/sync-manifest.json'];
  const bare = run({
    input: { apply: false },
    world: { [K.diff]: result(0, nulList(changed)) },
    baseFiles: noManifest,
  });
  assert.ok(
    canonicalOf(auditInputs(bare)[1] ?? '').includes(
      'docs/idd-helper-scripts.md',
    ),
  );

  const malformed = run({
    world: { [K.diff]: result(0, nulList(changed)) },
    baseFiles: { 'audit/sync-manifest.json': present('{ not json') },
  });
  assertRefused(malformed, 'scope', NEXT.stopAndReport, { exitStatus: null });
});

test('sync-pair modes retain independent targets and exclude generated copies', () => {
  const manifest = JSON.stringify({
    syncPairs: [
      { target: 'generated/exact.mjs', mode: 'exact' },
      { target: 'generated/concreted.md', mode: 'concreted' },
      { target: 'docs/contains.md', mode: 'contains' },
      { target: 'docs/structure.md', mode: 'structure' },
      {
        source: 'docs/issue-authoring-skill.md',
        target: 'skills/issue-authoring/references/contract.md',
        mode: 'contains',
      },
      {
        source: 'skills/issue-authoring/references/contract.md',
        target: '.claude/skills/issue-authoring/references/contract.md',
        mode: 'exact',
      },
    ],
  });
  const changed = [
    'generated/exact.mjs',
    'generated/concreted.md',
    'docs/contains.md',
    'docs/structure.md',
    'skills/issue-authoring/references/contract.md',
    '.claude/skills/issue-authoring/references/contract.md',
  ];
  const r = run({
    input: { apply: false },
    world: { [K.diff]: result(0, nulList(changed)) },
    baseFiles: {
      'audit/sync-manifest.json': { status: 'present', text: manifest },
    },
  });

  assert.equal(stepOf(r, 'scope').status, 'passed');
  assert.deepEqual(canonicalOf(auditInputs(r)[1] ?? ''), [
    'docs/contains.md',
    'docs/structure.md',
    'skills/issue-authoring/references/contract.md',
  ]);
});

test('missing and unsupported sync-pair modes refuse before gate or push', () => {
  const present = (text: string): BaseTextRead => ({ status: 'present', text });
  const cases = [
    {
      label: 'missing',
      pair: { target: 'docs/unknown.md' },
      reasonPattern: /no string mode/u,
    },
    {
      label: 'unsupported',
      pair: { target: 'docs/unknown.md', mode: 'generated' },
      reasonPattern: /unsupported mode/u,
    },
  ] as const;
  for (const { label, pair, reasonPattern } of cases) {
    const r = run({
      world: { [K.diff]: result(0, nulList(['src/scripts/claimed-push.mts'])) },
      baseFiles: {
        'audit/sync-manifest.json': present(
          JSON.stringify({ syncPairs: [pair] }),
        ),
      },
    });

    assertRefused(r, 'scope', NEXT.stopAndReport, { exitStatus: null });
    assert.match(stepOf(r, 'scope').reason, reasonPattern, label);
    assert.equal(stepOf(r, 'gate').status, 'skipped');
    noPush(r);
  }
});

test('the diff request uses --no-renames and the branch point from git merge-base', () => {
  const r = run({ input: { apply: false } });
  const mergeBase = r.calls.find(
    (call) => call.kind === 'git' && call.args[0] === 'merge-base',
  );
  const diff = r.calls.find(
    (call) => call.kind === 'git' && call.args[0] === 'diff',
  );
  assert.ok(mergeBase?.kind === 'git' && diff?.kind === 'git');
  assert.deepEqual(mergeBase.args, [
    'merge-base',
    `refs/remotes/origin/${BASE}`,
    'HEAD',
  ]);
  assert.deepEqual(diff.args, [
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    BRANCH_POINT,
  ]);
});

test('the production gh kind runs only the two reads, through ghText', () => {
  const dir = makeScratch();
  const record = join(dir, 'gh-args.jsonl');
  const restoreLoadControl = pinLoadControlOff();
  const restore = stubExecutable(
    'gh',
    `const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[2] === '9') {
  process.stderr.write('HTTP 404: Not Found\\n');
  process.exit(4);
}
if (args[0] === 'issue') {
  process.stdout.write(JSON.stringify({ title: 't', body: 'b' }) + '\\n');
  process.exit(0);
}
if (args[0] === 'repo') {
  process.stdout.write('main\\n');
  process.exit(0);
}
process.exit(3);
`,
  );
  try {
    const issueArgs = ['issue', 'view', '4375', '--json', 'title,body'];
    const repoArgs = [
      'repo',
      'view',
      '--json',
      'defaultBranchRef',
      '--jq',
      '.defaultBranchRef.name',
    ];
    const issue = runProductionCommand({
      kind: 'gh',
      args: issueArgs,
      cwd: dir,
    });
    assert.equal(issue.status, 0, issue.error ?? issue.stderr);
    assert.deepEqual(JSON.parse(issue.stdout), { title: 't', body: 'b' });
    const repo = runProductionCommand({ kind: 'gh', args: repoArgs, cwd: dir });
    assert.equal(repo.status, 0, repo.error ?? repo.stderr);
    assert.equal(repo.stdout, 'main');
    const missing = runProductionCommand({
      kind: 'gh',
      args: ['issue', 'view', '9', '--json', 'title,body'],
      cwd: dir,
    });
    assert.equal(missing.status, 4);
    assert.match(missing.stderr, /HTTP 404/u);
    const before = readFileSync(record, 'utf8');
    for (const args of [
      ['api', 'user'],
      ['issue', 'view', '4375', '--json', 'title,body,comments'],
      ['issue', 'view', '04375', '--json', 'title,body'],
      ['issue', 'view', '4375', '--json', 'title,body', '--repo', 'x/y'],
      ['repo', 'view', '--json', 'defaultBranchRef'],
      [],
    ]) {
      const refused = runProductionCommand({ kind: 'gh', args, cwd: dir });
      assert.equal(refused.status, null, args.join(' '));
      assert.equal(refused.signal, null);
      assert.match(refused.error ?? '', /refuses/u);
    }
    assert.equal(readFileSync(record, 'utf8'), before, 'no refused list ran');
    assert.deepEqual(
      before
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      [issueArgs, repoArgs, ['issue', 'view', '9', '--json', 'title,body']],
    );
  } finally {
    restore();
    restoreLoadControl();
  }
});

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): void {
  const ran = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(ran.status, 0, `git ${args.join(' ')}: ${ran.stderr}`);
}

test('readPrimaryPolicy reads the primary checkout, never the worktree copy', () => {
  const root = makeScratch();
  const primary = join(root, 'primary');
  const worktree = join(root, 'primary.issue-1-x');
  const env = fixtureEnv();
  const homedir = makeScratch();
  const identity = [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
  ];
  mkdirSync(primary);
  git(primary, ['init', '-q', '-b', 'main'], env);
  writePolicy(primary, JSON.stringify({ markerPrefix: 'primary-prefix' }));
  git(primary, ['add', '.'], env);
  git(primary, [...identity, 'commit', '-q', '-m', 'init'], env);
  git(primary, ['worktree', 'add', '-q', '-b', 'issue/1-x', worktree], env);
  writePolicy(worktree, JSON.stringify({ markerPrefix: 'branch-prefix' }));

  const read = readPrimaryPolicy(worktree, { env, homedir });
  assert.deepEqual(read, {
    ok: true,
    policy: { markerPrefix: 'primary-prefix' },
  });

  // No file at any tier is a null policy.
  rmSync(join(primary, '.github'), { recursive: true, force: true });
  assert.deepEqual(readPrimaryPolicy(worktree, { env, homedir }), {
    ok: true,
    policy: null,
  });

  writePolicy(primary, '{ not json');
  const unreadable = readPrimaryPolicy(worktree, { env, homedir });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.ok ? '' : unreadable.reason, /unreadable/u);

  const outside = readPrimaryPolicy(makeScratch(), { env, homedir });
  assert.equal(outside.ok, false);
});

test('win32 reads the Windows entry from the repository policy and trims it (#5419)', () => {
  const dir = makeScratch();
  const env = { GITHUB_ACTIONS: 'true' };
  writePolicy(
    dir,
    JSON.stringify({
      commands: {
        'pre-push-validate': 'pnpm run check',
        'pre-push-validate-windows': '  pnpm run lint  ',
      },
    }),
  );
  assert.deepEqual(readEffectiveGateCommand(dir, { env, platform: 'win32' }), {
    ok: true,
    command: 'pnpm run lint',
    source: 'pre-push-validate-windows',
  });
  assert.deepEqual(readEffectiveGateCommand(dir, { env, platform: 'linux' }), {
    ok: true,
    command: 'pnpm run check',
    source: 'pre-push-validate',
  });
});

test('win32 falls back to pre-push-validate when the Windows entry is not usable (#5419)', () => {
  const env = { GITHUB_ACTIONS: 'true' };
  const fallback = {
    ok: true,
    command: 'pnpm run check',
    source: 'pre-push-validate',
  };
  for (const windows of [
    undefined,
    '',
    '   ',
    42,
    '{{WINDOWS_COMMAND}}',
    'replace-me: the pre-push-validate-windows command',
  ]) {
    const dir = makeScratch();
    const commands: Record<string, unknown> = {
      'pre-push-validate': 'pnpm run check',
    };
    if (windows !== undefined) commands['pre-push-validate-windows'] = windows;
    writePolicy(dir, JSON.stringify({ commands }));
    assert.deepEqual(
      readEffectiveGateCommand(dir, { env, platform: 'win32' }),
      fallback,
      String(windows),
    );
  }
});

test('win32 never reads a Windows entry from the user-global tier (#5419)', () => {
  const dir = makeScratch();
  const configHome = makeScratch();
  mkdirSync(join(configHome, 'idd-skill'), { recursive: true });
  writeFileSync(
    join(configHome, 'idd-skill', 'config.json'),
    JSON.stringify({
      commands: {
        'pre-push-validate': 'echo user-global',
        'pre-push-validate-windows': 'echo user-global-windows',
      },
    }),
  );
  writePolicy(dir, JSON.stringify({ commands: { 'fix-validate': 'x' } }));
  const options = {
    env: { XDG_CONFIG_HOME: configHome },
    homedir: configHome,
    platform: 'win32' as const,
  };
  assert.deepEqual(readEffectiveGateCommand(dir, options), {
    ok: true,
    command: 'echo user-global',
    source: 'pre-push-validate',
  });
});

test('win32 refuses an unreadable repository policy even when the user-global tier holds a Windows entry (#5419)', () => {
  const dir = makeScratch();
  const configHome = makeScratch();
  mkdirSync(join(configHome, 'idd-skill'), { recursive: true });
  writeFileSync(
    join(configHome, 'idd-skill', 'config.json'),
    JSON.stringify({
      commands: { 'pre-push-validate-windows': 'echo user-global-windows' },
    }),
  );
  writePolicy(dir, '{ not json');
  const refusal = readEffectiveGateCommand(dir, {
    env: { XDG_CONFIG_HOME: configHome },
    homedir: configHome,
    platform: 'win32',
  });
  assert.equal(refusal.ok, false);
  assert.match(refusal.ok ? '' : refusal.reason, /unreadable/u);
});

test('a non-win32 platform never reads the Windows entry (#5419)', () => {
  const dir = makeScratch();
  writePolicy(
    dir,
    JSON.stringify({
      commands: {
        'pre-push-validate': 'pnpm run check',
        'pre-push-validate-windows': 'pnpm run lint',
      },
    }),
  );
  for (const platform of ['linux', 'darwin'] as const) {
    assert.deepEqual(
      readEffectiveGateCommand(dir, {
        env: { GITHUB_ACTIONS: 'true' },
        platform,
      }),
      { ok: true, command: 'pnpm run check', source: 'pre-push-validate' },
    );
  }
});

test('the win32 gate label names the Windows entry that ran (#5419)', () => {
  const r = run({
    platform: 'win32',
    gate: {
      ok: true,
      command: 'pnpm run lint',
      source: 'pre-push-validate-windows',
    },
    world: { [K.gate]: result(3) },
  });
  assertRefused(r, 'gate', NEXT.fixThenRerun, { exitStatus: 3 });
  assert.equal(
    stepOf(r, 'gate').reason,
    'commands.pre-push-validate-windows exited 3',
  );
});

test('the child-run gate label names the key the fixture read (#5419)', () => {
  const cwd = makeRepoDir({ localExec: { admission: { enabled: false } } });
  const state = makeScratch();
  const child = runCliInChild({
    gateCommand: `"${process.execPath}" -e "process.exit(3)"`,
    cwd,
    state,
    platform: 'win32',
    source: 'pre-push-validate-windows',
  });
  assert.equal(child.report.steps[4]?.status, 'failed');
  assert.equal(
    child.report.steps[4]?.reason,
    'commands.pre-push-validate-windows exited 3',
  );
});

// ---- The plan step (issue #6112) -------------------------------------------

const PLAN_URL = `https://github.com/kurone-kito/idd-skill/issues/${ISSUE}#issuecomment-900`;
const CLAIM_AT = '2027-01-02T18:00:00Z';
const PLAN_AT = '2027-01-02T18:10:00Z';
const LATER_AT = '2027-01-02T18:30:00Z';
const OWNER = 'kurone-kito';

/** The claimed-by marker of a claim on `branch`, as the issue records it. */
function claimBody(branch = BRANCH, claimId = CLAIM_ID): string {
  return `<!-- claimed-by: ${AGENT_ID} ${claimId} supersedes: none ${CLAIM_AT} branch: ${branch} -->\n\n_${AGENT_ID}: issue claim — IDD automation marker. Do not edit._`;
}

/** One comment line as the `plan` read prints it (one JSON object per line). */
function commentLine(
  id: number,
  login: string,
  createdAt: string,
  body: string,
): string {
  return JSON.stringify({
    id,
    html_url: `https://github.com/kurone-kito/idd-skill/issues/${ISSUE}#issuecomment-${id}`,
    login,
    created_at: createdAt,
    body,
  });
}

/** A plan comment by a trusted login, posted after the first claimed-by. */
const PLAN_BODY = 'Plan: edit the plan step and its tests.';

/** A run in which the branch is not on origin and the comments are `lines`. */
function offOriginScenario(
  lines: string[],
  planComment: string | null = PLAN_URL,
): Scenario {
  return {
    world: {
      [K.branchLsRemote]: result(0, ''),
      [K.planComments]: result(0, lines.join('\n')),
    },
    input: { planComment },
  };
}

test('a branch not on origin without --plan-comment stops at plan before the gate', () => {
  const r = run({
    world: { [K.branchLsRemote]: result(0, '') },
    input: { planComment: null },
  });
  assertRefused(r, 'plan', NEXT.planRepair);
  assert.match(stepOf(r, 'plan').reason, /no --plan-comment was given/u);
  assert.match(NEXT.planRepair, /B2/u);
  assert.match(NEXT.planRepair, /C1/u);
  assert.equal(
    r.count(K.planComments),
    0,
    'no comment is read without the flag',
  );
});

test('a qualifying plan comment lets a branch not on origin reach the gate and the push', () => {
  const r = run(
    offOriginScenario([
      commentLine(800, OWNER, CLAIM_AT, claimBody()),
      commentLine(900, OWNER, PLAN_AT, PLAN_BODY),
    ]),
  );
  assert.equal(r.report.pushed, true);
  assert.equal(stepOf(r, 'plan').status, 'passed');
  assert.equal(stepOf(r, 'gate').status, 'passed');
  assert.equal(r.count(K.planComments), 1);
});

test('an inherited plan comment after a predecessor claim passes under the successor claim', () => {
  const r = run(
    offOriginScenario([
      commentLine(800, OWNER, CLAIM_AT, claimBody(BRANCH, 'claim-predecessor')),
      commentLine(900, OWNER, PLAN_AT, PLAN_BODY),
      commentLine(901, OWNER, LATER_AT, claimBody()),
    ]),
  );
  assert.equal(stepOf(r, 'plan').status, 'passed');
  assert.equal(r.report.pushed, true);
});

test('a free-form note of a trusted login counts as a plan comment', () => {
  const r = run(
    offOriginScenario([
      commentLine(800, OWNER, CLAIM_AT, claimBody()),
      commentLine(900, OWNER, PLAN_AT, 'Hold: waiting for the base branch.'),
    ]),
  );
  assert.equal(stepOf(r, 'plan').status, 'passed');
});

test('each plan comment refusal is repairable and never reaches the gate', () => {
  const claim = commentLine(800, OWNER, CLAIM_AT, claimBody());
  const cases: Array<[string, Scenario]> = [
    [
      'a URL of another issue',
      offOriginScenario(
        [claim, commentLine(900, OWNER, PLAN_AT, PLAN_BODY)],
        `https://github.com/kurone-kito/idd-skill/issues/9999#issuecomment-900`,
      ),
    ],
    [
      'a pull request comment URL',
      offOriginScenario(
        [claim, commentLine(900, OWNER, PLAN_AT, PLAN_BODY)],
        `https://github.com/kurone-kito/idd-skill/pull/${ISSUE}#issuecomment-900`,
      ),
    ],
    [
      'a comment id that is not on the issue',
      offOriginScenario(
        [claim, commentLine(900, OWNER, PLAN_AT, PLAN_BODY)],
        `https://github.com/kurone-kito/idd-skill/issues/${ISSUE}#issuecomment-901`,
      ),
    ],
    [
      'a URL that is not a comment URL',
      offOriginScenario([claim], 'not-a-url'),
    ],
    [
      'an author outside the trusted set',
      offOriginScenario([
        claim,
        commentLine(900, 'someone-else', PLAN_AT, PLAN_BODY),
      ]),
    ],
    [
      'a body that is only a marker',
      offOriginScenario([
        claim,
        commentLine(
          900,
          OWNER,
          PLAN_AT,
          '<!-- unclaimed-by: claim-id-4375 2027-01-02T18:10:00Z -->',
        ),
      ]),
    ],
    [
      'a body that is only a live-status digest',
      offOriginScenario([
        claim,
        commentLine(
          900,
          OWNER,
          PLAN_AT,
          '<!-- idd-live-status: current -->\n\n| Phase | B2 |',
        ),
      ]),
    ],
    [
      'a body that is only a historical live-status digest',
      offOriginScenario([
        claim,
        commentLine(
          900,
          OWNER,
          PLAN_AT,
          '<!-- idd-live-status: historical -->',
        ),
      ]),
    ],
    [
      'a body that is only a live-status repair marker',
      offOriginScenario([
        claim,
        commentLine(900, OWNER, PLAN_AT, '<!-- idd-live-status-repair: v1 -->'),
      ]),
    ],
    [
      'a body that is only a cleanup-evidence marker',
      offOriginScenario([
        claim,
        commentLine(
          900,
          OWNER,
          PLAN_AT,
          '<!-- idd-cleanup-evidence: {"issue":6112} -->',
        ),
      ]),
    ],
    [
      'a marker-led body too long for the cut to read whole',
      offOriginScenario([
        claim,
        commentLine(900, OWNER, PLAN_AT, `<!-- note ${'a'.repeat(4096)}`),
      ]),
    ],
    [
      'a blank body',
      offOriginScenario([claim, commentLine(900, OWNER, PLAN_AT, '  \n ')]),
    ],
    [
      'a comment not later than the first claimed-by',
      offOriginScenario([claim, commentLine(900, OWNER, CLAIM_AT, PLAN_BODY)]),
    ],
  ];
  for (const [name, scenario] of cases) {
    const r = run(scenario);
    assertRefused(r, 'plan', NEXT.planRepair);
    assert.equal(stepOf(r, 'plan').exitStatus, undefined, name);
  }
});

test('a plan read with no trusted claimed-by for the branch stops and reports', () => {
  const r = run(
    offOriginScenario([commentLine(900, OWNER, PLAN_AT, PLAN_BODY)]),
  );
  assertRefused(r, 'plan', NEXT.stopAndReport);
});

test('a claimed-by from an untrusted login does not make the first claim', () => {
  const r = run(
    offOriginScenario([
      commentLine(800, 'someone-else', CLAIM_AT, claimBody()),
      commentLine(900, OWNER, PLAN_AT, PLAN_BODY),
    ]),
  );
  assertRefused(r, 'plan', NEXT.stopAndReport);
});

test('a claimed-by for another branch does not make the first claim', () => {
  const r = run(
    offOriginScenario([
      commentLine(800, OWNER, CLAIM_AT, claimBody('issue/9999-other-branch')),
      commentLine(900, OWNER, PLAN_AT, PLAN_BODY),
    ]),
  );
  assertRefused(r, 'plan', NEXT.stopAndReport);
});

test('a failed comments read stops and reports', () => {
  const r = run({
    world: {
      [K.branchLsRemote]: result(0, ''),
      [K.planComments]: result(1, '', 'HTTP 500'),
    },
    input: { planComment: PLAN_URL },
  });
  assertRefused(r, 'plan', NEXT.stopAndReport);
});

test('a read that is not one comment object per line stops and reports', () => {
  const r = run(offOriginScenario(['not json']));
  assertRefused(r, 'plan', NEXT.stopAndReport);
});

test('a claim assert with no trusted logins stops and reports before the comments are read', () => {
  for (const logins of [null, []]) {
    const r = run({
      world: {
        [K.assert]: result(0, claimJson(BRANCH, logins)),
        [K.branchLsRemote]: result(0, ''),
      },
      input: { planComment: PLAN_URL },
    });
    assertRefused(r, 'plan', NEXT.stopAndReport);
    assert.equal(r.count(K.planComments), 0);
  }
});

test('a branch already on origin passes the plan step without the flag or a comment read', () => {
  for (const planComment of [null, PLAN_URL]) {
    const r = run({ input: { planComment } });
    assert.equal(stepOf(r, 'plan').status, 'passed');
    assert.equal(r.count(K.planComments), 0);
    assert.equal(
      r.calls.filter((call) => call.kind === 'gh' && call.args[0] === 'api')
        .length,
      0,
      'no comments read runs for a branch on origin',
    );
  }
});

test('a dry run never runs the plan step or its reads', () => {
  const r = run({
    world: { [K.branchLsRemote]: result(0, '') },
    input: { apply: false, planComment: null },
  });
  assert.equal(r.report.mode, 'dry-run');
  assert.equal(stepOf(r, 'plan').status, 'skipped');
  assert.match(stepOf(r, 'plan').reason, /dry run/u);
  assert.equal(r.count(K.branchLsRemote), 0);
  assert.equal(r.count(K.planComments), 0);
});

test('parseArgs takes --plan-comment and rejects an empty value', () => {
  const base = ['--issue', '4375', '--claim-id', 'c', '--agent-id', AGENT_ID];
  assert.equal(
    parseArgs([...base, '--plan-comment', PLAN_URL]).planComment,
    PLAN_URL,
  );
  assert.throws(
    () => parseArgs([...base, '--plan-comment', ' ']),
    /--plan-comment must not be empty/u,
  );
});

test('runCli --help lists the --plan-comment flag', () => {
  const chunks: string[] = [];
  const deps: ClaimedPushDeps = {
    run: () => assert.fail('no command may run for --help'),
    platform: 'linux',
    realpath: () => assert.fail('no path may be resolved for --help'),
    readGateCommand: () => assert.fail('no policy may be read for --help'),
    readPolicy: () => assert.fail('no policy may be read for --help'),
    readBaseText: () => assert.fail('no file may be read for --help'),
    parseCandidates: () => assert.fail('no body may be parsed for --help'),
  };
  runCli(['--help'], deps, {
    stdout: { write: (text: string) => chunks.push(text) },
  });
  const help = chunks.join('');
  assert.match(help, /\[--plan-comment <url>\]/u);
  assert.match(help, /The seven steps are assert, location, scope, plan,/u);
});

test('the production gh kind runs the paged comments read and no other api list', () => {
  const dir = makeScratch();
  const record = join(dir, 'gh-args.jsonl');
  const restoreLoadControl = pinLoadControlOff();
  const restore = stubExecutable(
    'gh',
    `const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify(args) + '\\n');
if (args[0] === 'api') {
  process.stdout.write(JSON.stringify({ id: 900, login: 'kurone-kito' }) + '\\n');
  process.stdout.write(JSON.stringify({ id: 901, login: 'kurone-kito' }) + '\\n');
  process.exit(0);
}
process.exit(3);
`,
  );
  try {
    const planArgs = [
      'api',
      '--paginate',
      '--jq',
      PLAN_COMMENTS_FILTER,
      `repos/{owner}/{repo}/issues/${ISSUE}/comments?per_page=100`,
    ];
    const read = runProductionCommand({ kind: 'gh', args: planArgs, cwd: dir });
    assert.equal(read.status, 0, read.error ?? read.stderr);
    assert.equal(read.stdout.split('\n').length, 2);
    const other = runProductionCommand({
      kind: 'gh',
      args: ['api', '--paginate', 'repos/{owner}/{repo}/issues/4375/comments'],
      cwd: dir,
    });
    assert.equal(other.status, null);
    assert.match(other.error ?? '', /refuses/u);
    assert.deepEqual(
      readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      [planArgs],
      'only the allowed comments read ran',
    );
  } finally {
    restore();
    restoreLoadControl();
  }
});
