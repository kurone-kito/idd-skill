#!/usr/bin/env node
// idd-generated-from: src/scripts/claimed-push.mts
//
// The scripts/claimed-push.mjs copy is generated from this .mts source by
// `pnpm run build`. Edit the .mts source, never the generated .mjs. See
// docs/typescript-sources.md.
//
// Pushes a claimed branch only after the claim, the worktree location, the
// B3 scope check, and the configured pre-push gate have
// all passed in order (issues #4375 and #4480). The seven steps are `assert`,
// `location`, `scope`, `plan`, `gate`, `reassert`, and `push`. The `plan` step
// (issue #6112) runs only with `--apply`. When the branch is not on origin, it
// requires a plan comment on the issue by a trusted login, posted after the
// branch's first `claimed-by` comment; it reads only that the comment exists,
// who posted it, when, and that it is not only a marker. It reads a bounded prefix of the body only,
// and never judges the plan's substance.
// The `scope` step only reads: it runs `audit-authored-issue` on the issue body and on a copy whose
// leading `## Candidate files` section lists the paths the branch changed
// since its branch point. A count over a coherent S or M estimate is advisory
// drift (issue #5093), reported with structured evidence and never a stop;
// evidence the helper cannot check still stops before the push. The
// helper never forces, never retries, and never creates a commit. Every child
// process runs through an injectable runner, so a test can stub the claim
// assert, every git and gh read, the audit, the gate, and the push. The gate
// is the only child that runs through host-local admission (issue #4525): the
// payload's own `idd-local-admission -- /bin/sh -c <gate>`, except on Windows,
// where it runs in a shell directly as before.

import { type SpawnSyncOptions, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EFFORT_CANDIDATE_FILE_LIMITS } from './audit-authored-issue.mts';
import { resolveBundleRoot } from './bundle-root.mts';
import {
  parseCanonicalIntegerOrThrow,
  parseCliArgs,
  requireFlag,
} from './cli-args.mts';
import { isGeneratedMirrorOf } from './consistency-helpers.mts';
import { parseCandidateFiles } from './discover-shared-file-overlap.mts';
import { type EffortHint, parseEffortMarker } from './effort.mts';
import {
  DEFAULT_GH_PAGINATED_TIMEOUT_MS,
  GH_TEXT_LOOP_OPTIONS,
  GH_TEXT_LOOP_TIMEOUT_OPTIONS,
  ghText,
} from './gh-exec.mts';
import { isNotDispatchedRefusal } from './github-api-refusal.mts';
import type { HelperCliResult } from './helper-cli-runner.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  isHelperErrorEnvelopeEnabled,
  markCliUsageError,
  runHelperCli,
} from './helper-cli-runner.mts';
import { loadLayeredLocalPolicy } from './idd-config.mts';
import { parseLocalWorktreeList } from './local-worktree-occupancy.mts';
import { maskMarkdownForScan } from './markdown-code.mts';
import {
  countMarkerOccurrences,
  normalizeMarkerPrefix,
  operationalMarkerPrefixByStart,
  parseClaimComment,
} from './marker-helpers.mts';
import { escapeRegex } from './marker-regex.mts';
import {
  inspectDevelopmentBranch,
  resolveEffectiveDevelopmentBranch,
} from './policy-helpers.mts';
import {
  IDD_CLEANUP_EVIDENCE_PREFIX,
  LIVE_STATUS_DIGEST_HISTORICAL_MARKER,
  LIVE_STATUS_DIGEST_MARKER,
  LIVE_STATUS_DIGEST_REPAIR_MARKER,
} from './protocol-helpers.mts';

const CLAIMED_PUSH_FLAG_SPEC = {
  '--issue': { type: 'string' },
  '--claim-id': { type: 'string' },
  '--agent-id': { type: 'string' },
  '--nonce': { type: 'string' },
  '--expected-scope-sha256': { type: 'string' },
  '--plan-comment': { type: 'string' },
  '--apply': { type: 'boolean' },
  '--help': { type: 'boolean', short: 'h' },
} as const;

/** The remote is fixed: the helper never takes a remote argument. */
const REMOTE_NAME = 'origin';

/** The claim assert is the existing helper, run as a child process. */
const CLAIM_ASSERT_SCRIPT = 'resume-claim-routing.mjs';

/** The scope check runs the existing authored-issue audit as it stands. */
const AUDIT_SCRIPT = 'audit-authored-issue.mjs';

/** The gate runs through the payload's own host-local admission helper. */
const LOCAL_ADMISSION_SCRIPT = 'idd-local-admission.mjs';
/** The stall watchdog for the direct (win32) gate path, issue #5413. */
const PRE_PUSH_WATCHDOG_SCRIPT = 'pre-push-watchdog.mjs';

/**
 * The shell the admitted gate string goes to, as one argv element after `-c`.
 * It is the shell `shell: true` uses on POSIX, so the string parses as before.
 */
const GATE_SHELL = '/bin/sh';

/** Exit status when the Pueue daemon is unavailable (issue #5117). */
const ADMISSION_UNAVAILABLE_STATUS = 69;

/** Exit status of an admission wait that reached `maxWait` (issue #4428). */
const ADMISSION_EXPIRED_STATUS = 75;

/** Exit status of an admission refusal, or of a stop it could not deliver. */
const ADMISSION_REFUSED_STATUS = 2;

/**
 * Exit status when a pueue task may have started but its outcome could not be
 * verified (issue #5156). A gate that exits 3 on its own shares the status.
 */
const ADMISSION_OUTCOME_UNKNOWN_STATUS = 3;

/** The one audit finding the scope step reads. */
const EFFORT_FINDING_ID = 'effort-candidate-file-limit';

/** The sync manifest, read at the branch point for its `syncPairs` targets. */
const SYNC_MANIFEST_PATH = 'audit/sync-manifest.json';

/** Modes whose `target` is a generated copy rather than a canonical path. */
const GENERATED_SYNC_PAIR_MODES = new Set(['exact', 'concreted']);

/** Every sync-pair mode the scope check can classify. */
const SUPPORTED_SYNC_PAIR_MODES = new Set([
  'exact',
  'concreted',
  'contains',
  'structure',
]);

/** The only default-branch read the `gh` kind runs. */
const REPO_DEFAULT_BRANCH_ARGS = [
  'repo',
  'view',
  '--json',
  'defaultBranchRef',
  '--jq',
  '.defaultBranchRef.name',
] as const;

/** An ATX heading, as the `## Candidate files` parser recognizes one. */
const ATX_HEADING = /^ {0,3}#{1,6}\s+/u;

/*
 * The parser's Setext rules (`discover-shared-file-overlap.mts`, which does
 * not export them): an underline ends the section when the line over it is
 * a non-blank paragraph line, not a list item, a quote, or a list item's
 * indented continuation.
 */
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/u;
const LIST_OR_QUOTE_LINE = /^ {0,3}(?:[-*+][ \t]+|\d+[.)][ \t]+|>)/u;
const INDENTED_LINE = /^[ \t]+\S/u;

/**
 * A generated-from banner is read from a file's first 200 bytes, the window
 * `build-ts` and `audit-docs` use, so an example banner line further down a
 * document (as in `docs/typescript-sources.md`) never marks it generated.
 */
const GENERATED_BANNER_SCAN_BYTES = 200;

/** How the audit counts canonical paths, stated in every scope reason. */
const AUDIT_COUNT_RULE =
  'the audit counts distinct parsed keys, so paths that share a key count once, and its parser drops a token with no "/" or "." or with whitespace, so such a path is not counted';

/** Captured child output above this size is reported as a failed run. */
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** A dirty-tree reason lists at most this many status lines. */
const MAX_STATUS_LINES = 20;

const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** A github.com origin: https, http, git, ssh, git+ssh, ssh+git, or scp-style. */
const GITHUB_ORIGIN_PATTERN =
  /^(?:(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^/@]+@)?github\.com(?::\d+)?\/|(?:[^/@:]+@)?github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/*$/iu;

/** An origin whose host is github.com, however malformed its path. */
const GITHUB_HOST_PATTERN =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@]+@)?github\.com(?=[:/]|$)/iu;

/** The next action each refusal carries, one per row of the issue's table. */
const NEXT_ACTION = {
  staleClaim: 'stop and re-read the claim',
  helperInstallation: 'check the helper installation, then rerun',
  stopAndReport: 'stop and report',
  runFromWorktree: 'run the helper from the claimed worktree',
  switchBranch: 'switch the worktree to the claimed branch',
  commitThenRerun: 'stage and commit, then rerun',
  fixThenRerun: 'fix the failure, commit, and rerun',
  gateStalled:
    'the gate printed nothing for the stall window and its process tree was ended: do not rerun blindly; report the last output line named above and stop',
  originLocal:
    'the origin or a push URL is a local path, so the gate did not run: set it to the GitHub remote with git remote set-url origin <github-url> (and git remote set-url --push for a push URL), in the claimed checkout, then rerun the helper; do not push by hand',
  configureGate: 'configure the command or run the written gate by hand',
  admissionUnavailable:
    'if the stderr above has a line exactly equal to "local-admission: pueue daemon is not accepting commands", the gate did not start: report it, and do not rerun the helper or push by hand; otherwise the gate itself exited 69: fix the failure, commit, and rerun',
  admissionExpired:
    'if the stderr above has a "local-admission: expired" line (a helper error envelope JSON line can follow it), the gate did not start: report it, and do not rerun the helper or push by hand; otherwise the gate itself exited 75: fix the failure, commit, and rerun',
  admissionRefused:
    'if the stderr above has a "local-admission:" line that ends with "command not started" (admission refused before the gate started) or says the lock stays held until the command exits (the gate started and could not be stopped), stop and report without changing the repository policy, and do not rerun; otherwise the gate itself exited 2: fix the failure, commit, and rerun',
  admissionOutcomeUnknown:
    'if the stderr above has a line that contains "local-admission: pueue task outcome unknown" or "local-admission: pueue error:", the gate may already have run: report it, check the state of the pueue task that line names by id or label (if it names either), and do not rerun the helper or push by hand; otherwise the gate itself exited 3: fix the failure, commit, and rerun',
  commitOrDiscard: 'commit or discard what the gate changed, then rerun',
  rerunForHead: 'rerun the helper so the gate sees the new HEAD',
  planRepair:
    'if your B2 plan comment already exists on the issue, rerun with --plan-comment set to its URL; otherwise go back to B2 (Create and refine plan) in idd-work.instructions.md (Lite: lite/idd-work-lite.instructions.md), post the plan as an issue comment, then rerun with its URL; if B3 had already started, disclose the late plan on the issue, name the skipped checkpoint, post the plan with a note that it is late, and run C1 on the completed diff before rerunning',
  readGitError: 'read the git error in the worktree and fix it, then rerun',
  pushRejected: (branch: string): string =>
    `read git's message, fetch and inspect ${REMOTE_NAME}/${branch}, never force`,
  pushUnknown: 'read the remote branch before any new push, no retry',
  scopeOverrun:
    'stop without pushing: the effort evidence cannot support a numerical advisory, so follow the Scope overrun rule in idd-work.instructions.md',
  scopeAssessmentChanged:
    'rerun the dry-run, reconcile the report, and retry with its assessment SHA-256',
  staleBase: (base: string): string =>
    `run node scripts/clone-lock.mjs --exec --agent-id <your agent id> -- git fetch ${REMOTE_NAME} +refs/heads/${base}:refs/remotes/${REMOTE_NAME}/${base} (see docs/idd-helper-scripts.md, "Clone-scoped lock"), then rerun the helper once; if the base is still stale, stop, report both SHAs, and do not push`,
} as const;

/** What a child process reported. `status` is null without an exit status. */
export interface CommandResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error?: string;
  /**
   * True when GitHub API load control refused a `gh` read before any process
   * started. The read was not attempted, so it is not a broken installation.
   */
  notDispatched?: boolean;
  /**
   * True when the stall watchdog ended a silent pre-push gate (issue #5413).
   * The gate had started, so this is not a failed installation, and it has no
   * exit status.
   */
  stalled?: boolean;
  /**
   * True when the watchdog refused to start the gate because the origin or a
   * push URL names a local path (issue #5413). The gate did not run.
   */
  originRefused?: boolean;
}

export type CommandRequest =
  | { kind: 'git'; args: readonly string[]; cwd: string }
  | {
      kind: 'helper';
      script: string;
      args: readonly string[];
      cwd: string;
      /** Written to the child's input; without it the input is ignored. */
      stdin?: string;
    }
  | {
      /**
       * Only the issue read, the default-branch read, and the plan step's
       * paged issue-comments read; see `isAllowedGhRead`.
       */
      kind: 'gh';
      args: readonly string[];
      cwd: string;
    }
  | GateRequest;

/** The configured pre-push command, run in the worktree. */
export interface GateRequest {
  kind: 'gate';
  command: string;
  cwd: string;
  /**
   * True: run as one `idd-local-admission -- /bin/sh -c <command>` child.
   * False (Windows): run the command in a shell directly, as before #4525.
   */
  admission: boolean;
  /**
   * Stall window for the direct (win32) watchdog, in milliseconds. Production
   * callers omit it and get the watchdog's default; tests set a short window.
   */
  stallWindowMs?: number;
}

export type CommandRunner = (request: CommandRequest) => CommandResult;

/** The configured key a gate command was read from (#5419). */
export type GateCommandSource =
  | 'pre-push-validate-windows'
  | 'pre-push-validate';

export type GateCommandRead =
  | { ok: true; command: string; source: GateCommandSource }
  | { ok: false; reason: string };

/** The layered effective policy; `policy` is null when no tier has a file. */
export type PolicyRead =
  | { ok: true; policy: unknown }
  | { ok: false; reason: string };

/** One file's text at the branch point. */
export type BaseTextRead =
  | { status: 'present'; text: string }
  | { status: 'absent' }
  | { status: 'error'; reason: string };

export interface ClaimedPushDeps {
  run: CommandRunner;
  /**
   * The platform that routes the gate: every platform but `win32` runs it
   * through `idd-local-admission`, which never takes the lock on `win32`.
   */
  platform: NodeJS.Platform;
  /** Canonical path, or null when the path cannot be resolved. */
  realpath: (path: string) => string | null;
  /**
   * The effective gate command for this worktree. On `win32` the platform
   * selects `commands.pre-push-validate-windows` when it is usable (#5419).
   */
  readGateCommand: (
    worktree: string,
    platform: NodeJS.Platform,
  ) => GateCommandRead;
  /** The layered effective policy of the primary checkout, never the worktree's copy. */
  readPolicy: (worktree: string) => PolicyRead;
  /** A file's text at the branch point (`git ls-tree`, then `git show`). */
  readBaseText: (
    worktree: string,
    branchPoint: string,
    path: string,
  ) => BaseTextRead;
  /** The `## Candidate files` parser the audit counts with. */
  parseCandidates: (body: string) => string[];
}

export interface ClaimedPushInput {
  issue: number;
  claimId: string;
  agentId: string;
  nonce: string | null;
  /**
   * Optional optimistic-concurrency guard for an assessment reported before
   * apply. It never bypasses a fresh scope audit.
   */
  expectedScopeSha256?: string | null;
  /**
   * URL of the B2 plan comment on the issue. Read only by the `plan` step,
   * and only while the branch is not on origin (issue #6112).
   */
  planComment?: string | null;
  apply: boolean;
  /** Directory the worktree is resolved from (`git rev-parse --show-toplevel`). */
  cwd: string;
}

export type ClaimedPushStepId =
  | 'assert'
  | 'location'
  | 'scope'
  | 'plan'
  | 'gate'
  | 'reassert'
  | 'push';

export interface ClaimedPushStep {
  id: ClaimedPushStepId;
  status: 'passed' | 'failed' | 'skipped';
  /** Present when a command ran; null when it ended without an exit status. */
  exitStatus?: number | null;
  reason: string;
  /** Non-empty on every failed step. */
  nextAction?: string;
  /** Read-only evidence returned by the scope step in both modes. */
  assessment?: ClaimedPushScopeAssessment;
}

/**
 * What the scope step can say about the authored estimate, from counts alone.
 * `within-estimate`: a coherent checked S or M estimate with every own count
 * at or under its limit. `advisory-drift`: a coherent checked S or M estimate
 * with a count over its limit, including above eight; the drift is evidence,
 * never a stop. `not-assessed`: no coherent checked S or M evidence (L,
 * absent, malformed, or an unverifiable footer), an audit-exempt split child
 * over its limit, or a refusal; the helper makes no numerical claim. The value
 * measures breadth only, not intent,
 * complexity, safety, or the ability to finish.
 */
export type ScopeDisposition =
  | 'within-estimate'
  | 'advisory-drift'
  | 'not-assessed';

export interface ClaimedPushScopeAssessment {
  originalBodySha256: string;
  estimatedEffort: EffortHint | null;
  /**
   * The estimate after the in-memory S-to-M copy, when that copy applied.
   * Never a measured size, and never effort L.
   */
  effectiveEffort: EffortHint | null;
  /** True only when the in-memory S-to-M copy passed both M audits. */
  correctionApplied: boolean;
  disposition: ScopeDisposition;
  canonicalChangedPaths: string[];
  actualCanonicalPathCount: number;
  auditParsedPathCount: number;
  originalIssueBodyAudit: ScopeAuditEvidence;
  originalCanonicalPathsAudit: ScopeAuditEvidence;
  correctedIssueBodyAudit?: ScopeAuditEvidence;
  correctedCanonicalPathsAudit?: ScopeAuditEvidence;
  assessmentSha256: string;
}

export interface ScopeAuditEvidence {
  result: 'pass' | 'fail';
  detail: string;
  visibleLineAgreement: 'pass' | 'fail' | 'unavailable';
}

export interface ClaimedPushReport {
  mode: 'dry-run' | 'apply';
  /** True after a push, false when none ran, null when its outcome is unknown. */
  pushed: boolean | null;
  issue: number;
  branch: string | null;
  worktree: string | null;
  steps: ClaimedPushStep[];
  pushedSha?: string;
  pushMessage?: string;
}

type StepOutcome = Omit<ClaimedPushStep, 'id'>;

interface Context {
  input: ClaimedPushInput;
  deps: ClaimedPushDeps;
  worktree: string | null;
  /** The primary checkout, as the `location` step read it. */
  primary: string | null;
  branch: string | null;
  /** The lower-cased trusted marker logins the claim assert printed; null when none. */
  trustedLogins: string[] | null;
  recordedHead: string | null;
  pushed: boolean | null;
  pushedSha: string | null;
  pushMessage: string | null;
  scopeAssessment: ClaimedPushScopeAssessment | null;
}

type CommandEnd =
  | { kind: 'exit'; status: number }
  | { kind: 'signal'; signal: string; detail: string }
  | { kind: 'no-start'; detail: string };

function classifyEnd(result: CommandResult): CommandEnd {
  if (result.status !== null) {
    return { kind: 'exit', status: result.status };
  }
  if (result.signal !== null && result.signal !== '') {
    return {
      kind: 'signal',
      signal: result.signal,
      detail: result.error?.trim() ?? '',
    };
  }
  return {
    kind: 'no-start',
    detail: result.error?.trim() || 'no exit status was reported',
  };
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

function withDetail(summary: string, detail: string): string {
  return detail === '' ? summary : `${summary}: ${detail}`;
}

function failed(
  reason: string,
  nextAction: string,
  exitStatus?: number | null,
): StepOutcome {
  return {
    status: 'failed',
    reason,
    nextAction,
    ...(exitStatus === undefined ? {} : { exitStatus }),
  };
}

function describeEnd(what: string, end: CommandEnd): string {
  if (end.kind === 'exit') {
    return `${what} exited ${end.status}`;
  }
  if (end.kind === 'signal') {
    return withDetail(`${what} was killed by signal ${end.signal}`, end.detail);
  }
  return `${what} could not start: ${end.detail}`;
}

type GitRead =
  | { ok: true; stdout: string }
  | { ok: false; reason: string; exitStatus: number | null };

/** Run one git read in the worktree; any non-zero end is a failed read. */
function readGit(
  ctx: Context,
  args: readonly string[],
  cwd: string | null = ctx.worktree,
): GitRead {
  const result = ctx.deps.run({ kind: 'git', args, cwd: cwd ?? ctx.input.cwd });
  const end = classifyEnd(result);
  if (end.kind === 'exit' && end.status === 0) {
    return { ok: true, stdout: result.stdout };
  }
  return {
    ok: false,
    reason: withDetail(
      describeEnd(`git ${args.join(' ')}`, end),
      end.kind === 'exit' ? firstLine(result.stderr) : '',
    ),
    exitStatus: end.kind === 'exit' ? end.status : null,
  };
}

function readHead(
  ctx: Context,
):
  | { sha: string; failure?: undefined }
  | { sha?: undefined; failure: StepOutcome } {
  const head = readGit(ctx, ['rev-parse', 'HEAD']);
  if (!head.ok) {
    return {
      failure: failed(head.reason, NEXT_ACTION.readGitError, head.exitStatus),
    };
  }
  const sha = head.stdout.trim();
  if (!GIT_OBJECT_ID.test(sha)) {
    return {
      failure: failed(
        'git rev-parse HEAD did not print an object id',
        NEXT_ACTION.readGitError,
        0,
      ),
    };
  }
  return { sha };
}

/** Run the claim assert for the context's worktree and identity. */
function runAssert(ctx: Context): {
  outcome: StepOutcome;
  branch: string | null;
} {
  const { input, worktree } = ctx;
  const args = [
    '--issue',
    String(input.issue),
    '--assert',
    '--claim-id',
    input.claimId,
    '--agent-id',
    input.agentId,
    ...(input.nonce === null ? [] : ['--nonce', input.nonce]),
    '--worktree',
    worktree ?? '',
  ];
  const result = ctx.deps.run({
    kind: 'helper',
    script: CLAIM_ASSERT_SCRIPT,
    args,
    cwd: worktree ?? input.cwd,
  });
  const end = classifyEnd(result);
  const what = 'the claim assert';
  if (end.kind === 'no-start') {
    return {
      outcome: failed(
        describeEnd(what, end),
        NEXT_ACTION.helperInstallation,
        null,
      ),
      branch: null,
    };
  }
  if (end.kind === 'signal') {
    return {
      outcome: failed(describeEnd(what, end), NEXT_ACTION.staleClaim, null),
      branch: null,
    };
  }
  if (end.status !== 0) {
    return {
      outcome: failed(
        withDetail(describeEnd(what, end), firstLine(result.stderr)),
        NEXT_ACTION.staleClaim,
        end.status,
      ),
      branch: null,
    };
  }
  const branch = claimedBranchOf(result.stdout);
  if (branch === null) {
    return {
      outcome: failed(
        'the claim assert exited 0 but its output named no claimed branch',
        NEXT_ACTION.staleClaim,
        0,
      ),
      branch: null,
    };
  }
  ctx.trustedLogins = trustedLoginsOf(result.stdout);
  return {
    outcome: {
      status: 'passed',
      exitStatus: 0,
      reason: `the claim holds for issue ${input.issue} on branch ${branch}`,
    },
    branch,
  };
}

/**
 * The lower-cased logins that the claim assert trusts, from its
 * `policy.trusted_marker_logins`. Null when the field is missing, not an
 * array, or empty: the `plan` step then stops and reports (issue #6112).
 */
function trustedLoginsOf(stdout: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const policy = isRecord(parsed) ? parsed.policy : undefined;
    const logins = isRecord(policy) ? policy.trusted_marker_logins : undefined;
    if (!Array.isArray(logins)) {
      return null;
    }
    const names = logins
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value !== '');
    return names.length === 0 ? null : names;
  } catch {
    return null;
  }
}

function claimedBranchOf(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const claim =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { active_claim?: unknown }).active_claim
        : undefined;
    const branch =
      typeof claim === 'object' && claim !== null
        ? (claim as { branch?: unknown }).branch
        : undefined;
    return typeof branch === 'string' && branch.trim() !== ''
      ? branch.trim()
      : null;
  } catch {
    return null;
  }
}

function stepAssert(ctx: Context): StepOutcome {
  const top = readGit(ctx, ['rev-parse', '--show-toplevel'], ctx.input.cwd);
  // Only the line terminator goes; a path may legally end in whitespace.
  const worktree = top.ok ? top.stdout.replace(/\r?\n$/u, '') : '';
  if (!top.ok || worktree === '') {
    return failed(
      top.ok ? 'git rev-parse --show-toplevel printed nothing' : top.reason,
      NEXT_ACTION.runFromWorktree,
      top.ok ? 0 : top.exitStatus,
    );
  }
  ctx.worktree = worktree;
  const { outcome, branch } = runAssert(ctx);
  ctx.branch = branch;
  return outcome;
}

/** The repository part of the origin slug, else the primary basename. */
function resolveRepoName(
  origin: string,
  primary: string,
): { ok: true; name: string } | { ok: false; reason: string } {
  const match = GITHUB_ORIGIN_PATTERN.exec(origin);
  if (match?.[2] !== undefined) {
    return { ok: true, name: match[2] };
  }
  if (GITHUB_HOST_PATTERN.test(origin)) {
    return {
      ok: false,
      // The URL is left out: it can carry credentials, and the report is pasted.
      reason:
        'the origin URL is on github.com but is not an owner/repository path',
    };
  }
  return { ok: true, name: basename(primary) };
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function stepLocation(ctx: Context): StepOutcome {
  const { branch, worktree } = ctx;
  if (branch === null || worktree === null) {
    // Unreachable: runClaimedPush skips this step after any failed step, and
    // a passed assert sets both values. A missing value is a programming
    // error, not a refusal of the claim or the tree.
    throw new Error(
      'claimed-push: the location step ran without a passed assert',
    );
  }
  const prefix = `issue/${ctx.input.issue}-`;
  if (!branch.startsWith(prefix)) {
    return failed(
      `the claimed branch ${branch} does not start with ${prefix}`,
      NEXT_ACTION.stopAndReport,
      0,
    );
  }

  const list = readGit(ctx, ['worktree', 'list', '--porcelain', '-z']);
  if (!list.ok) {
    return failed(list.reason, NEXT_ACTION.runFromWorktree, list.exitStatus);
  }
  const firstField = list.stdout.split('\0')[0] ?? '';
  const primary = firstField.startsWith('worktree ')
    ? firstField.slice('worktree '.length)
    : '';
  if (primary === '') {
    return failed(
      'git worktree list did not name the primary checkout first',
      NEXT_ACTION.runFromWorktree,
      0,
    );
  }
  // The scope step runs the audit from here, so it reads the primary's policy.
  ctx.primary = primary;

  // A repository without an origin remote falls back to the primary basename.
  const originRead = ctx.deps.run({
    kind: 'git',
    args: ['remote', 'get-url', REMOTE_NAME],
    cwd: worktree,
  });
  const originEnd = classifyEnd(originRead);
  if (originEnd.kind !== 'exit') {
    return failed(
      describeEnd(`git remote get-url ${REMOTE_NAME}`, originEnd),
      NEXT_ACTION.runFromWorktree,
      null,
    );
  }
  const origin = originEnd.status === 0 ? originRead.stdout.trim() : '';
  const repoName = resolveRepoName(origin, primary);
  if (!repoName.ok) {
    return failed(repoName.reason, NEXT_ACTION.runFromWorktree, 0);
  }

  const expected = join(
    dirname(primary),
    `${repoName.name}.${branch.replaceAll('/', '-')}`,
  );
  const expectedReal = ctx.deps.realpath(expected);
  if (expectedReal === null) {
    return failed(
      `the expected sibling worktree ${expected} does not exist or cannot be resolved`,
      NEXT_ACTION.runFromWorktree,
    );
  }
  const actualReal = ctx.deps.realpath(worktree);
  if (actualReal === null) {
    return failed(
      `the worktree ${worktree} cannot be resolved`,
      NEXT_ACTION.runFromWorktree,
    );
  }
  if (!samePath(expectedReal, actualReal)) {
    return failed(
      `the worktree ${actualReal} is not the sibling path ${expectedReal} of the claimed branch`,
      NEXT_ACTION.runFromWorktree,
      0,
    );
  }

  const current = readGit(ctx, ['branch', '--show-current']);
  if (!current.ok) {
    return failed(current.reason, NEXT_ACTION.switchBranch, current.exitStatus);
  }
  const currentBranch = current.stdout.trim();
  if (currentBranch === '') {
    return failed(
      'HEAD is detached; the worktree is on no branch',
      NEXT_ACTION.switchBranch,
      0,
    );
  }
  if (currentBranch !== branch) {
    return failed(
      `the worktree is on branch ${currentBranch}, not the claimed branch ${branch}`,
      NEXT_ACTION.switchBranch,
      0,
    );
  }
  return {
    status: 'passed',
    exitStatus: 0,
    reason: `the worktree ${actualReal} is the sibling path of ${branch} and is on that branch`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Read<T> = { ok: true; value: T } | { ok: false; failure: StepOutcome };

/** Run one allowed `gh` read in the worktree; any non-zero end refuses. */
function readGh(ctx: Context, args: readonly string[]): Read<string> {
  const result = ctx.deps.run({
    kind: 'gh',
    args,
    cwd: ctx.worktree ?? ctx.input.cwd,
  });
  const end = classifyEnd(result);
  const what = `gh ${args.slice(0, 2).join(' ')}`;
  if (end.kind === 'no-start') {
    return {
      ok: false,
      failure: result.notDispatched
        ? failed(
            withDetail(
              `${what} was refused by GitHub API load control before it started`,
              end.detail,
            ),
            NEXT_ACTION.stopAndReport,
            null,
          )
        : failed(describeEnd(what, end), NEXT_ACTION.helperInstallation, null),
    };
  }
  if (end.kind === 'signal' || end.status !== 0) {
    return {
      ok: false,
      failure: failed(
        withDetail(
          describeEnd(what, end),
          end.kind === 'exit' ? firstLine(result.stderr) : '',
        ),
        NEXT_ACTION.stopAndReport,
        end.kind === 'exit' ? end.status : null,
      ),
    };
  }
  return { ok: true, value: result.stdout };
}

/** Item 4(a) of issue #4480: the issue title and body, both non-empty. */
function readIssue(ctx: Context): Read<{ title: string; body: string }> {
  const read = readGh(ctx, [
    'issue',
    'view',
    String(ctx.input.issue),
    '--json',
    'title,body',
  ]);
  if (!read.ok) {
    return read;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.value);
  } catch {
    parsed = undefined;
  }
  const title = isRecord(parsed) ? parsed.title : undefined;
  const body = isRecord(parsed) ? parsed.body : undefined;
  if (typeof title !== 'string' || typeof body !== 'string') {
    return {
      ok: false,
      failure: failed(
        `gh issue view ${ctx.input.issue} did not print a JSON object with a title and a body`,
        NEXT_ACTION.stopAndReport,
        0,
      ),
    };
  }
  if (title.trim() === '' || body.trim() === '') {
    return {
      ok: false,
      failure: failed(
        `issue ${ctx.input.issue} has an empty ${title.trim() === '' ? 'title' : 'body'}`,
        NEXT_ACTION.stopAndReport,
        0,
      ),
    };
  }
  return { ok: true, value: { title: title.trim(), body } };
}

interface BaseState {
  base: string;
}

/**
 * Item 4(c): the effective base, which must exist on origin and as its
 * remote-tracking ref. A remote-tracking ref that is missing or differs from
 * the SHA `git ls-remote` prints is stale and refuses with the fetch next
 * action, naming both SHAs: a ref behind origin would add paths to the
 * branch-point diff, and a ref ahead of or diverged from origin (after a
 * force-push) would hide paths, so no verdict is trusted against either.
 */
function resolveBase(ctx: Context, policy: unknown): Read<BaseState> {
  let liveDefault: string | null = null;
  if (inspectDevelopmentBranch(policy).status === 'absent') {
    const read = readGh(ctx, REPO_DEFAULT_BRANCH_ARGS);
    if (!read.ok) {
      return read;
    }
    const name = read.value.trim();
    if (
      inspectDevelopmentBranch({ developmentBranch: name }).status !==
      'configured'
    ) {
      return {
        ok: false,
        failure: failed(
          `the live default branch name is unusable (${JSON.stringify(name)})`,
          NEXT_ACTION.stopAndReport,
          0,
        ),
      };
    }
    liveDefault = name;
  }
  const target = resolveEffectiveDevelopmentBranch(policy, liveDefault);
  if (
    (target.status !== 'configured' && target.status !== 'default') ||
    target.branch === undefined
  ) {
    return {
      ok: false,
      failure: failed(
        target.status === 'invalid'
          ? `the policy's developmentBranch is invalid: ${target.reason ?? 'unknown reason'}`
          : 'no development branch could be resolved',
        NEXT_ACTION.stopAndReport,
        null,
      ),
    };
  }
  const base = target.branch;
  const remote = readGit(ctx, ['ls-remote', '--heads', REMOTE_NAME, base]);
  if (!remote.ok) {
    return {
      ok: false,
      failure: failed(
        remote.reason,
        NEXT_ACTION.readGitError,
        remote.exitStatus,
      ),
    };
  }
  const remoteLine = remote.stdout
    .split(/\r?\n/u)
    .find((line) => line.trimEnd().endsWith(`\trefs/heads/${base}`));
  const remoteSha = remoteLine?.split('\t')[0]?.trim() ?? '';
  if (!GIT_OBJECT_ID.test(remoteSha)) {
    return {
      ok: false,
      failure: failed(
        `${REMOTE_NAME} has no branch ${base}`,
        NEXT_ACTION.stopAndReport,
        0,
      ),
    };
  }
  const tracking = ctx.deps.run({
    kind: 'git',
    args: [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/remotes/${REMOTE_NAME}/${base}`,
    ],
    cwd: ctx.worktree ?? ctx.input.cwd,
  });
  const trackingEnd = classifyEnd(tracking);
  const trackingSha = tracking.stdout.trim();
  if (
    trackingEnd.kind === 'exit' &&
    trackingEnd.status === 1 &&
    trackingSha === ''
  ) {
    return {
      ok: false,
      failure: failed(
        `the base ${base} is stale: ${REMOTE_NAME} has ${remoteSha}, and refs/remotes/${REMOTE_NAME}/${base} is missing`,
        NEXT_ACTION.staleBase(base),
        1,
      ),
    };
  }
  if (trackingEnd.kind !== 'exit' || trackingEnd.status !== 0) {
    return {
      ok: false,
      failure: failed(
        withDetail(
          describeEnd(
            `git rev-parse refs/remotes/${REMOTE_NAME}/${base}`,
            trackingEnd,
          ),
          trackingEnd.kind === 'exit' ? firstLine(tracking.stderr) : '',
        ),
        NEXT_ACTION.readGitError,
        trackingEnd.kind === 'exit' ? trackingEnd.status : null,
      ),
    };
  }
  if (!GIT_OBJECT_ID.test(trackingSha)) {
    return {
      ok: false,
      failure: failed(
        `git rev-parse refs/remotes/${REMOTE_NAME}/${base} did not print an object id`,
        NEXT_ACTION.readGitError,
        0,
      ),
    };
  }
  if (trackingSha !== remoteSha) {
    return {
      ok: false,
      failure: failed(
        `the base ${base} is stale: ${REMOTE_NAME} has ${remoteSha}, and refs/remotes/${REMOTE_NAME}/${base} has ${trackingSha}`,
        NEXT_ACTION.staleBase(base),
        0,
      ),
    };
  }
  return { ok: true, value: { base } };
}

function gitPathList(stdout: string): string[] {
  return stdout.split('\0').filter((path) => path !== '');
}

/** Generated-copy targets in the branch-point manifest's `syncPairs`. */
function readGeneratedSyncTargets(
  ctx: Context,
  worktree: string,
  branchPoint: string,
): Read<Set<string>> {
  const read = ctx.deps.readBaseText(worktree, branchPoint, SYNC_MANIFEST_PATH);
  if (read.status === 'error') {
    return {
      ok: false,
      failure: failed(read.reason, NEXT_ACTION.readGitError, null),
    };
  }
  if (read.status === 'absent') {
    return { ok: true, value: new Set() };
  }
  const malformed = (detail: string): Read<Set<string>> => ({
    ok: false,
    failure: failed(
      `${SYNC_MANIFEST_PATH} at the branch point ${branchPoint} is malformed: ${detail}`,
      NEXT_ACTION.stopAndReport,
      null,
    ),
  });
  let manifest: unknown;
  try {
    manifest = JSON.parse(read.text);
  } catch (error) {
    return malformed(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(manifest)) {
    return malformed('it is not a JSON object');
  }
  const pairs = manifest.syncPairs;
  if (pairs === undefined) {
    return { ok: true, value: new Set() };
  }
  if (!Array.isArray(pairs)) {
    return malformed('syncPairs is not an array');
  }
  const targets = new Set<string>();
  for (const [index, pair] of pairs.entries()) {
    const target = isRecord(pair) ? pair.target : undefined;
    if (typeof target !== 'string' || target === '') {
      return malformed(`syncPairs entry ${index + 1} has no target`);
    }
    const mode = isRecord(pair) ? pair.mode : undefined;
    if (typeof mode !== 'string') {
      return malformed(`syncPairs entry ${index + 1} has no string mode`);
    }
    if (!SUPPORTED_SYNC_PAIR_MODES.has(mode)) {
      return malformed(
        `syncPairs entry ${index + 1} has unsupported mode ${JSON.stringify(mode)}`,
      );
    }
    if (GENERATED_SYNC_PAIR_MODES.has(mode)) {
      targets.add(target);
    }
  }
  return { ok: true, value: targets };
}

/**
 * Item 4(d): every path the branch changed since its branch point, committed
 * or not, minus generated copies and branch-point `syncPairs` targets whose
 * mode is `exact` or `concreted`. `contains` and `structure` targets remain
 * canonical. Both exclusions read the branch point, never the branch, so a
 * branch cannot exclude its own files.
 */
function readCanonicalPaths(
  ctx: Context,
  base: string,
): Read<{ branchPoint: string; paths: string[] }> {
  const worktree = ctx.worktree ?? ctx.input.cwd;
  const gitFailure = (read: GitRead & { ok: false }): Read<never> => ({
    ok: false,
    failure: failed(read.reason, NEXT_ACTION.readGitError, read.exitStatus),
  });
  const mergeBase = readGit(ctx, [
    'merge-base',
    `refs/remotes/${REMOTE_NAME}/${base}`,
    'HEAD',
  ]);
  if (!mergeBase.ok) {
    return gitFailure(mergeBase);
  }
  const branchPoint = mergeBase.stdout.trim();
  if (!GIT_OBJECT_ID.test(branchPoint)) {
    return {
      ok: false,
      failure: failed(
        'git merge-base did not print an object id',
        NEXT_ACTION.readGitError,
        0,
      ),
    };
  }
  // -z keeps core.quotePath from quoting a path; --no-renames lists both
  // sides of a rename.
  const diff = readGit(ctx, [
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    branchPoint,
  ]);
  if (!diff.ok) {
    return gitFailure(diff);
  }
  const untracked = readGit(ctx, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);
  if (!untracked.ok) {
    return gitFailure(untracked);
  }
  const changed = [
    ...new Set([...gitPathList(diff.stdout), ...gitPathList(untracked.stdout)]),
  ].sort();

  const generatedTargets = readGeneratedSyncTargets(ctx, worktree, branchPoint);
  if (!generatedTargets.ok) {
    return generatedTargets;
  }
  const paths: string[] = [];
  for (const path of changed) {
    if (generatedTargets.value.has(path)) {
      continue;
    }
    const text = ctx.deps.readBaseText(worktree, branchPoint, path);
    if (text.status === 'error') {
      return {
        ok: false,
        failure: failed(text.reason, NEXT_ACTION.readGitError, null),
      };
    }
    // #5149: the same generated-mirror detection the scope-overrun readiness
    // audit uses (isGeneratedMirrorOf in consistency-helpers.mts).
    if (
      text.status === 'present' &&
      isGeneratedMirrorOf(text.text, path, GENERATED_BANNER_SCAN_BYTES)
    ) {
      continue;
    }
    paths.push(path);
  }
  if (paths.length === 0) {
    return {
      ok: false,
      failure: failed(
        `the branch changed no canonical path since its branch point ${branchPoint}`,
        NEXT_ACTION.stopAndReport,
        0,
      ),
    };
  }
  return { ok: true, value: { branchPoint, paths } };
}

/** The canonical `## Candidate files` section the copy leads with. */
function canonicalSection(paths: readonly string[]): string {
  return `## Candidate files\n\n${paths.map((path) => `- \`${path}\``).join('\n')}\n\n`;
}

/** Whether the body has an ATX heading after its first line, as the parser masks it. */
function hasHeadingAfterFirstLine(body: string): boolean {
  const lines = maskMarkdownForScan(body, {
    inlineCode: 'keep',
    htmlComments: 'mask',
    htmlBlocks: 'mask',
  }).split(/\r?\n/u);
  return lines.some(
    (line, index) =>
      index >= 1 &&
      (ATX_HEADING.test(line) ||
        (index >= 2 &&
          SETEXT_UNDERLINE.test(line) &&
          isSetextContentLine(lines, index - 1))),
  );
}

/** Whether `lines[index]` can be the text of a Setext heading under it. */
function isSetextContentLine(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (line.trim() === '' || LIST_OR_QUOTE_LINE.test(line)) {
    return false;
  }
  if (!INDENTED_LINE.test(line)) {
    return true;
  }
  let above = index - 1;
  while (above >= 0 && INDENTED_LINE.test(lines[above] ?? '')) {
    above -= 1;
  }
  return !LIST_OR_QUOTE_LINE.test(lines[above] ?? '');
}

type AuditVerdict =
  | {
      ok: true;
      result: 'pass' | 'fail';
      detail: string;
      exitStatus: number;
      visibleLineAgreement: 'pass' | 'fail' | 'unavailable';
    }
  | { ok: false; failure: StepOutcome };

/** The `effort-candidate-file-limit` finding of one audit's JSON report. */
function effortFindingOf(
  stdout: string,
): { result: 'pass' | 'fail'; detail: string } | 'malformed' | 'missing' {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return 'malformed';
  }
  if (!isRecord(report) || !Array.isArray(report.findings)) {
    return 'malformed';
  }
  const findings = report.findings.filter(
    (entry: unknown) => isRecord(entry) && entry.id === EFFORT_FINDING_ID,
  ) as Record<string, unknown>[];
  if (findings.length === 0) {
    return 'missing';
  }
  if (findings.length !== 1) return 'malformed';
  const finding = findings[0];
  if (finding === undefined) return 'malformed';
  if (finding.result !== 'pass' && finding.result !== 'fail') {
    return 'malformed';
  }
  return {
    result: finding.result,
    detail: typeof finding.detail === 'string' ? finding.detail : '',
  };
}

/** The correction also needs the audit's independent footer-pair verdict. */
function visibleAgreementOf(stdout: string): 'pass' | 'fail' | 'unavailable' {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return 'unavailable';
  }
  if (!isRecord(report) || !Array.isArray(report.findings)) {
    return 'unavailable';
  }
  const findings = report.findings.filter(
    (entry: unknown) =>
      isRecord(entry) && entry.id === 'effort-visible-line-agreement',
  ) as Record<string, unknown>[];
  if (findings.length !== 1) return 'unavailable';
  const finding = findings[0];
  if (finding?.result !== 'pass' && finding?.result !== 'fail') {
    return 'unavailable';
  }
  return finding.result;
}

/** Distinguish a single explicit visible/hidden mismatch from other failures. */
function hasExplicitEffortMismatch(
  body: string,
  markerPrefix: string,
  verdict: AuditVerdict,
  expected: EffortHint | null,
): boolean {
  if (
    !verdict.ok ||
    expected === null ||
    verdict.visibleLineAgreement !== 'fail'
  ) {
    return false;
  }
  const effort = parseEffortMarker(body, markerPrefix);
  if (!effort.present || effort.malformed || effort.value !== expected) {
    return false;
  }
  const masked = maskMarkdownForScan(body);
  if (countMarkerOccurrences(masked, markerPrefix, 'effort') !== 1) {
    return false;
  }
  const markerPattern = new RegExp(
    `<!--\\s*${escapeRegex(markerPrefix)}-effort:\\s*([^\\s>]+)\\s*-->`,
    'iu',
  );
  const marker = markerPattern.exec(masked);
  if (marker?.[1]?.toUpperCase() !== expected || marker.index === undefined) {
    return false;
  }
  const beforeMarker = masked.slice(0, marker.index).replace(/\s+$/u, '');
  const paragraph = beforeMarker.split(/\n\s*\n/u).at(-1) ?? '';
  const visible = /_Effort:\s*([A-Za-z]+)/u.exec(paragraph);
  const visibleValue = visible?.[1]?.toUpperCase();
  return visibleValue !== undefined && visibleValue !== expected;
}

/** Item 5: one audit run; its exit status is not the verdict. */
function runAudit(
  ctx: Context,
  label: string,
  body: string,
  markerPrefix: string,
  title: string,
): AuditVerdict {
  const result = ctx.deps.run({
    kind: 'helper',
    script: AUDIT_SCRIPT,
    args: [
      '--shape',
      'child',
      '--stdin',
      '--marker-prefix',
      markerPrefix,
      '--title',
      title,
    ],
    cwd: ctx.primary ?? ctx.input.cwd,
    stdin: body,
  });
  const end = classifyEnd(result);
  const what = `the audit of ${label}`;
  if (end.kind === 'no-start') {
    return {
      ok: false,
      failure: failed(
        describeEnd(what, end),
        NEXT_ACTION.helperInstallation,
        null,
      ),
    };
  }
  if (end.kind === 'signal') {
    return {
      ok: false,
      failure: failed(describeEnd(what, end), NEXT_ACTION.stopAndReport, null),
    };
  }
  const finding = effortFindingOf(result.stdout);
  if (finding === 'malformed' || finding === 'missing') {
    return {
      ok: false,
      failure: failed(
        withDetail(
          `${describeEnd(what, end)} ${
            finding === 'malformed'
              ? 'and did not print one JSON object with a findings array'
              : `and reported no ${EFFORT_FINDING_ID} finding`
          }`,
          firstLine(result.stderr),
        ),
        NEXT_ACTION.stopAndReport,
        end.status,
      ),
    };
  }
  return {
    ok: true,
    ...finding,
    exitStatus: end.status,
    visibleLineAgreement: visibleAgreementOf(result.stdout),
  };
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

interface EffortTokenRange {
  start: number;
  end: number;
}

function rawOffsetForNormalizedIndex(raw: string, offset: number): number {
  let rawIndex = 0;
  let normalizedIndex = 0;
  while (normalizedIndex < offset && rawIndex < raw.length) {
    if (raw[rawIndex] === '\r' && raw[rawIndex + 1] === '\n') {
      rawIndex += 2;
    } else {
      rawIndex += 1;
    }
    normalizedIndex += 1;
  }
  return rawIndex;
}

/**
 * Locate the visible and hidden tokens of one S or M estimate only after the
 * existing parser and audit have established their classification and
 * agreement. The mask keeps HTML comments and HTML blocks visible, matching
 * parseEffortMarker and the audit; it masks fenced, indented, and inline
 * code. Returned offsets address the raw body, including CRLF line endings.
 * Finding exactly one active visible token and one active hidden token is the
 * evidence that the estimate is coherent and checked.
 */
function locateEffortTokens(
  body: string,
  markerPrefix: string,
  value: 'S' | 'M',
): { visible: EffortTokenRange; marker: EffortTokenRange } | null {
  const effort = parseEffortMarker(body, markerPrefix);
  if (!effort.present || effort.malformed || effort.value !== value) {
    return null;
  }
  const normalized = body.replace(/\r\n/gu, '\n');
  const masked = maskMarkdownForScan(body);
  if (
    masked.length !== normalized.length ||
    countMarkerOccurrences(masked, markerPrefix, 'effort') !== 1
  ) {
    return null;
  }

  const markerPattern = new RegExp(
    `<!--\\s*${escapeRegex(markerPrefix)}-effort:\\s*([^\\s>]+)\\s*-->`,
    'giu',
  );
  const markers = [...masked.matchAll(markerPattern)];
  if (markers.length !== 1) return null;
  const markerMatch = markers[0];
  const markerValue = markerMatch?.[1];
  const markerStart = markerMatch?.index;
  if (
    markerMatch === undefined ||
    markerValue?.toUpperCase() !== value ||
    markerStart === undefined
  ) {
    return null;
  }

  const beforeMarker = masked.slice(0, markerStart).replace(/\s+$/u, '');
  const paragraph = beforeMarker.split(/\n\s*\n/u).at(-1) ?? '';
  const paragraphStart = beforeMarker.length - paragraph.length;
  const visiblePattern = /_Effort:\s*([A-Za-z]+)/gu;
  const visibleMatches = [...paragraph.matchAll(visiblePattern)];
  if (
    visibleMatches.length !== 1 ||
    visibleMatches[0]?.[1]?.toUpperCase() !== value
  ) {
    return null;
  }
  const visibleMatch = visibleMatches[0];
  const visibleToken = visibleMatch?.[1];
  const visibleMatchStart = visibleMatch?.index;
  if (
    visibleMatch === undefined ||
    visibleToken === undefined ||
    visibleMatchStart === undefined
  ) {
    return null;
  }
  const visibleStart =
    paragraphStart +
    visibleMatchStart +
    visibleMatch[0].lastIndexOf(visibleToken);
  const markerTokenStart =
    markerStart + markerMatch[0].lastIndexOf(markerValue);
  const visibleRawStart = rawOffsetForNormalizedIndex(body, visibleStart);
  const markerRawStart = rawOffsetForNormalizedIndex(body, markerTokenStart);
  if (
    body
      .slice(visibleRawStart, visibleRawStart + visibleToken.length)
      .toUpperCase() !== value ||
    body
      .slice(markerRawStart, markerRawStart + markerValue.length)
      .toUpperCase() !== value
  ) {
    return null;
  }
  return {
    visible: {
      start: visibleRawStart,
      end: visibleRawStart + visibleToken.length,
    },
    marker: { start: markerRawStart, end: markerRawStart + markerValue.length },
  };
}

function correctEffortSTokens(
  body: string,
  ranges: { visible: EffortTokenRange; marker: EffortTokenRange },
): string | null {
  const replacements = [ranges.visible, ranges.marker].sort(
    (left, right) => right.start - left.start,
  );
  let corrected = body;
  for (const range of replacements) {
    if (corrected.slice(range.start, range.end).toUpperCase() !== 'S') {
      return null;
    }
    corrected = `${corrected.slice(0, range.start)}M${corrected.slice(range.end)}`;
  }
  return corrected;
}

function scopeAuditEvidence(
  audit: AuditVerdict & { ok: true },
): ScopeAuditEvidence {
  return {
    result: audit.result,
    detail: audit.detail,
    visibleLineAgreement: audit.visibleLineAgreement,
  };
}

function makeScopeAssessment(input: {
  body: string;
  estimatedEffort: EffortHint | null;
  effectiveEffort: EffortHint | null;
  correctionApplied: boolean;
  disposition: ScopeDisposition;
  paths: readonly string[];
  auditParsedPathCount: number;
  originalBody: AuditVerdict & { ok: true };
  originalCanonical: AuditVerdict & { ok: true };
  correctedBody?: AuditVerdict & { ok: true };
  correctedCanonical?: AuditVerdict & { ok: true };
}): ClaimedPushScopeAssessment {
  const evidence = {
    originalBodySha256: createHash('sha256')
      .update(input.body, 'utf8')
      .digest('hex'),
    estimatedEffort: input.estimatedEffort,
    effectiveEffort: input.effectiveEffort,
    correctionApplied: input.correctionApplied,
    disposition: input.disposition,
    canonicalChangedPaths: [...input.paths],
    actualCanonicalPathCount: input.paths.length,
    auditParsedPathCount: input.auditParsedPathCount,
    originalIssueBodyAudit: scopeAuditEvidence(input.originalBody),
    originalCanonicalPathsAudit: scopeAuditEvidence(input.originalCanonical),
    ...(input.correctedBody === undefined
      ? {}
      : { correctedIssueBodyAudit: scopeAuditEvidence(input.correctedBody) }),
    ...(input.correctedCanonical === undefined
      ? {}
      : {
          correctedCanonicalPathsAudit: scopeAuditEvidence(
            input.correctedCanonical,
          ),
        }),
  };
  return {
    ...evidence,
    assessmentSha256: createHash('sha256')
      .update(JSON.stringify(evidence), 'utf8')
      .digest('hex'),
  };
}

function assessmentGuard(
  ctx: Context,
  assessment: ClaimedPushScopeAssessment,
): StepOutcome | null {
  const expected = ctx.input.expectedScopeSha256 ?? null;
  if (expected !== null && expected !== assessment.assessmentSha256) {
    return failed(
      `the scope assessment changed: expected ${expected}, read ${assessment.assessmentSha256}`,
      NEXT_ACTION.scopeAssessmentChanged,
      0,
    );
  }
  if (ctx.input.apply && assessment.correctionApplied && expected === null) {
    return failed(
      'apply of a corrected S-to-M assessment requires --expected-scope-sha256 from the verified report',
      NEXT_ACTION.scopeAssessmentChanged,
      0,
    );
  }
  return null;
}

/**
 * The B3 scope check of `idd-work.instructions.md`, read-only. It reads the
 * issue, the primary checkout's policy, and the base, builds the canonical
 * paths, and runs `audit-authored-issue` on the issue body and on a copy that
 * leads with those paths as its `## Candidate files` section. The verdict of
 * each run is its `effort-candidate-file-limit` finding.
 */
function stepScope(ctx: Context): StepOutcome {
  const { worktree, primary } = ctx;
  if (worktree === null || primary === null) {
    // Unreachable: a passed location step sets both values.
    throw new Error(
      'claimed-push: the scope step ran without a passed location',
    );
  }
  const policyRead = ctx.deps.readPolicy(worktree);
  if (!policyRead.ok) {
    return failed(policyRead.reason, NEXT_ACTION.stopAndReport, null);
  }
  const policy = policyRead.policy ?? null;

  const issue = readIssue(ctx);
  if (!issue.ok) {
    return issue.failure;
  }
  const markerPrefix = normalizeMarkerPrefix(
    isRecord(policy) ? policy.markerPrefix : undefined,
  );
  const baseRead = resolveBase(ctx, policy);
  if (!baseRead.ok) {
    return baseRead.failure;
  }
  const { base } = baseRead.value;
  const canonical = readCanonicalPaths(ctx, base);
  if (!canonical.ok) {
    return canonical.failure;
  }
  const { paths } = canonical.value;
  const { title, body } = issue.value;

  // A backtick ends the bullet's code span early and a line break ends the
  // bullet, so the parser would read another path, or none, for such a path.
  // A replacement character means git printed bytes that are not UTF-8, so
  // two such paths can decode to one string and count once.
  const unwritable = paths.filter((path) => /[`\r\n\uFFFD]/u.test(path));
  if (unwritable.length > 0) {
    return failed(
      `the canonical path(s) ${unwritable.map((path) => JSON.stringify(path)).join(', ')} hold a backtick, a line break, or bytes that are not UTF-8, so a ## Candidate files bullet cannot carry them and the audit could not count them`,
      NEXT_ACTION.stopAndReport,
      0,
    );
  }

  if (!hasHeadingAfterFirstLine(body)) {
    return failed(
      `issue ${ctx.input.issue}'s body has no heading after its first line, so a leading ## Candidate files section would run to the end of the body`,
      NEXT_ACTION.stopAndReport,
      0,
    );
  }
  const section = canonicalSection(paths);
  const copy = `${section}${body}`;
  const sectionKeys = ctx.deps.parseCandidates(section);
  if (!sameList(ctx.deps.parseCandidates(copy), sectionKeys)) {
    return failed(
      'the copy of the body does not parse to exactly the canonical ## Candidate files section, so the audit would not count the canonical paths',
      NEXT_ACTION.stopAndReport,
      null,
    );
  }
  const counted = `${paths.length} canonical path(s), which the audit counts as ${sectionKeys.length} (${paths.join(', ')}); ${AUDIT_COUNT_RULE}`;

  const original = runAudit(ctx, 'the issue body', body, markerPrefix, title);
  if (!original.ok) {
    return original.failure;
  }
  const scoped = runAudit(
    ctx,
    'the body with the canonical paths',
    copy,
    markerPrefix,
    title,
  );
  if (!scoped.ok) {
    return scoped.failure;
  }
  const effort = parseEffortMarker(body, markerPrefix);
  const estimatedEffort =
    effort.present && !effort.malformed ? effort.value : null;
  const originalVisibleLineMismatch =
    estimatedEffort === 'S' &&
    (hasExplicitEffortMismatch(body, markerPrefix, original, estimatedEffort) ||
      hasExplicitEffortMismatch(copy, markerPrefix, scoped, estimatedEffort));
  const originalsPass =
    original.result === 'pass' &&
    scoped.result === 'pass' &&
    !originalVisibleLineMismatch;

  // Numerical drift is advisory evidence, never a stop. It is recognized only
  // from a coherent, checked S or M estimate: the existing parser, both
  // audits' visible-line agreement, and the offset locator must each find one
  // active visible and one active hidden token. Each count is then compared
  // with the band's limit by the helper's own arithmetic, so neither the
  // finding ID nor its prose decides it.
  const bandEstimate =
    estimatedEffort === 'S' || estimatedEffort === 'M' ? estimatedEffort : null;
  const bandLimit =
    bandEstimate === null ? null : EFFORT_CANDIDATE_FILE_LIMITS[bandEstimate];
  const ranges =
    bandEstimate !== null &&
    original.visibleLineAgreement === 'pass' &&
    scoped.visibleLineAgreement === 'pass'
      ? locateEffortTokens(body, markerPrefix, bandEstimate)
      : null;
  const bodyKeyCount = ctx.deps.parseCandidates(body).length;
  const overBody = bandLimit !== null && bodyKeyCount > bandLimit;
  const overCanonical = bandLimit !== null && sectionKeys.length > bandLimit;
  const overActual = bandLimit !== null && paths.length > bandLimit;
  const driftNote =
    bandEstimate === null || bandLimit === null
      ? ''
      : `the ${bandEstimate} estimate allows ${bandLimit} candidate file(s); the issue body lists ${bodyKeyCount}, and the canonical paths are ${sectionKeys.length} audit-parsed and ${paths.length} actual; the count measures breadth, not intent, so it is advisory evidence for one plan reassessment, never a stop`;
  const assess = (extra: {
    disposition: ScopeDisposition;
    effectiveEffort?: EffortHint | null;
    correctionApplied?: boolean;
    correctedBody?: AuditVerdict & { ok: true };
    correctedCanonical?: AuditVerdict & { ok: true };
  }): ClaimedPushScopeAssessment => {
    const assessment = makeScopeAssessment({
      body,
      estimatedEffort,
      effectiveEffort: extra.effectiveEffort ?? estimatedEffort,
      correctionApplied: extra.correctionApplied ?? false,
      disposition: extra.disposition,
      paths,
      auditParsedPathCount: sectionKeys.length,
      originalBody: original,
      originalCanonical: scoped,
      ...(extra.correctedBody === undefined
        ? {}
        : { correctedBody: extra.correctedBody }),
      ...(extra.correctedCanonical === undefined
        ? {}
        : { correctedCanonical: extra.correctedCanonical }),
    });
    ctx.scopeAssessment = assessment;
    return assessment;
  };

  if (originalsPass) {
    // Both audits passed. A key count over the limit then means the audit
    // exempted it (a `Split out of` child), so the helper makes no numerical
    // claim; only paths the audit parser omitted leave actual drift.
    const exempt = overBody || overCanonical;
    const assessment = assess({
      disposition:
        ranges === null || exempt
          ? 'not-assessed'
          : overActual
            ? 'advisory-drift'
            : 'within-estimate',
    });
    const guard = assessmentGuard(ctx, assessment);
    if (guard !== null) return { ...guard, assessment };
    return {
      status: 'passed',
      exitStatus: 0,
      reason: `${EFFORT_FINDING_ID} passes on the issue body (${original.detail}) and with the canonical paths (${scoped.detail}); ${counted}${
        assessment.disposition === 'advisory-drift'
          ? `; advisory estimate drift: ${driftNote}; assessment ${assessment.assessmentSha256}`
          : ''
      }`,
      assessment,
    };
  }

  const parts = [
    ...(original.result === 'fail'
      ? [`${EFFORT_FINDING_ID} fails on the issue body: ${original.detail}`]
      : []),
    ...(scoped.result === 'fail'
      ? [
          `${EFFORT_FINDING_ID} fails with the canonical paths: ${scoped.detail}`,
        ]
      : []),
    ...(originalVisibleLineMismatch
      ? [
          `effort-visible-line-agreement fails (issue body: ${original.visibleLineAgreement}; canonical paths: ${scoped.visibleLineAgreement})`,
        ]
      : []),
  ];
  const explained =
    (original.result !== 'fail' || overBody) &&
    (scoped.result !== 'fail' || overCanonical);
  const refuse = (): StepOutcome => {
    const assessment = assess({ disposition: 'not-assessed' });
    parts.push(counted);
    const limitFailure =
      original.result === 'fail'
        ? original
        : scoped.result === 'fail'
          ? scoped
          : null;
    return {
      ...failed(
        parts.join('; '),
        limitFailure === null
          ? NEXT_ACTION.stopAndReport
          : NEXT_ACTION.scopeOverrun,
        limitFailure?.exitStatus ?? scoped.exitStatus,
      ),
      assessment,
    };
  };

  if (ranges === null || bandEstimate === null) {
    parts.push(
      'the effort evidence is not one coherent S or M estimate with agreeing visible and hidden footers, so no numerical advisory applies',
    );
    return refuse();
  }
  if (!explained) {
    parts.push(
      `a failed finding is not explained by a candidate count over the ${bandEstimate} limit of ${bandLimit}, so no numerical advisory applies`,
    );
    return refuse();
  }

  const withinM =
    paths.length <= EFFORT_CANDIDATE_FILE_LIMITS.M &&
    bodyKeyCount <= EFFORT_CANDIDATE_FILE_LIMITS.M;
  if (bandEstimate !== 'S' || !withinM) {
    // Counts above the M maximum have no M copy to verify, and an M estimate
    // has no wider band: report the raw counts and assign no effort L.
    const assessment = assess({ disposition: 'advisory-drift' });
    const guard = assessmentGuard(ctx, assessment);
    if (guard !== null) return { ...guard, assessment };
    return {
      status: 'passed',
      exitStatus: 0,
      reason: `advisory estimate drift: ${EFFORT_FINDING_ID} failed ${[
        ...(original.result === 'fail' ? ['on the issue body'] : []),
        ...(scoped.result === 'fail' ? ['with the canonical paths'] : []),
      ].join(
        ' and ',
      )} (the raw audit results are in the assessment, and their authoring-time split advice does not apply to a claimed issue); ${counted}; ${driftNote}; assessment ${assessment.assessmentSha256}`,
      assessment,
    };
  }

  const correctedBody = correctEffortSTokens(body, ranges);
  if (correctedBody === null) {
    parts.push('the S tokens could not be rewritten in the in-memory copy');
    return refuse();
  }
  const correctedCanonicalBody = `${section}${correctedBody}`;
  const corrected = runAudit(
    ctx,
    'the corrected M issue body',
    correctedBody,
    markerPrefix,
    title,
  );
  if (!corrected.ok) return corrected.failure;
  const correctedScoped = runAudit(
    ctx,
    'the corrected M body with the canonical paths',
    correctedCanonicalBody,
    markerPrefix,
    title,
  );
  if (!correctedScoped.ok) return correctedScoped.failure;
  const correctedPass =
    corrected.result === 'pass' &&
    correctedScoped.result === 'pass' &&
    corrected.visibleLineAgreement === 'pass' &&
    correctedScoped.visibleLineAgreement === 'pass';
  if (correctedPass) {
    const assessment = assess({
      disposition: 'advisory-drift',
      effectiveEffort: 'M',
      correctionApplied: true,
      correctedBody: corrected,
      correctedCanonical: correctedScoped,
    });
    const guard = assessmentGuard(ctx, assessment);
    if (guard !== null) return { ...guard, assessment };
    return {
      status: 'passed',
      exitStatus: 0,
      reason: `the coherent S estimate was reassessed as M: ${corrected.detail}; ${correctedScoped.detail}; ${counted}; the actual canonical path count is within the M maximum of ${EFFORT_CANDIDATE_FILE_LIMITS.M}; advisory estimate drift: ${driftNote}; assessment ${assessment.assessmentSha256}`,
      assessment,
    };
  }
  parts.push(
    `the M correction audits did not both pass with visible-line agreement (body: ${corrected.result}/${corrected.visibleLineAgreement}; canonical paths: ${correctedScoped.result}/${correctedScoped.visibleLineAgreement})`,
  );
  const assessment = assess({
    disposition: 'not-assessed',
    correctedBody: corrected,
    correctedCanonical: correctedScoped,
  });
  parts.push(counted);
  return {
    ...failed(
      parts.join('; '),
      NEXT_ACTION.scopeOverrun,
      original.result === 'fail' ? original.exitStatus : scoped.exitStatus,
    ),
    assessment,
  };
}

/** A failed outcome when the tree is dirty or unreadable, else null. */
function checkCleanTree(
  ctx: Context,
  when: 'before' | 'after',
): StepOutcome | null {
  // --ignore-submodules=none overrides diff.ignoreSubmodules and
  // submodule.<name>.ignore, which would otherwise hide a dirty submodule.
  const status = readGit(ctx, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  if (!status.ok) {
    return failed(status.reason, NEXT_ACTION.readGitError, status.exitStatus);
  }
  const lines = status.stdout.split(/\r?\n/u).filter((line) => line !== '');
  if (lines.length === 0) {
    return null;
  }
  const shown = lines.slice(0, MAX_STATUS_LINES).join('\n');
  const more =
    lines.length > MAX_STATUS_LINES
      ? `\n... and ${lines.length - MAX_STATUS_LINES} more`
      : '';
  return failed(
    `the working tree is not clean ${when} the gate:\n${shown}${more}`,
    when === 'before'
      ? NEXT_ACTION.commitThenRerun
      : NEXT_ACTION.commitOrDiscard,
    0,
  );
}

/**
 * The next action for a gate that exited non-zero. The helper cannot read the
 * admission's stderr lines (they stream to this process's stderr with the
 * gate's output), so for the statuses `idd-local-admission` also returns
 * for its own outcomes, the next action names the line that tells them from
 * the gate's own status (core "Admission expiry": bare `75` is command
 * status). Exit `3` names its lines as text they contain, not lines that start
 * with it: the gate's output shares this stream, so an unfinished gate line
 * can carry the notice at its end (issue #5156).
 */
function gateFailureAction(admission: boolean, status: number): string {
  if (admission && status === ADMISSION_UNAVAILABLE_STATUS) {
    return NEXT_ACTION.admissionUnavailable;
  }
  if (admission && status === ADMISSION_EXPIRED_STATUS) {
    return NEXT_ACTION.admissionExpired;
  }
  if (admission && status === ADMISSION_REFUSED_STATUS) {
    return NEXT_ACTION.admissionRefused;
  }
  if (admission && status === ADMISSION_OUTCOME_UNKNOWN_STATUS) {
    return NEXT_ACTION.admissionOutcomeUnknown;
  }
  return NEXT_ACTION.fixThenRerun;
}

function stepGate(ctx: Context): StepOutcome {
  const dirty = checkCleanTree(ctx, 'before');
  if (dirty !== null) {
    return dirty;
  }
  const head = readHead(ctx);
  if (head.failure !== undefined) {
    return head.failure;
  }
  ctx.recordedHead = head.sha;

  const gate = ctx.deps.readGateCommand(
    ctx.worktree ?? ctx.input.cwd,
    ctx.deps.platform,
  );
  if (!gate.ok) {
    return failed(gate.reason, NEXT_ACTION.configureGate);
  }
  const admission = ctx.deps.platform !== 'win32';
  const result = ctx.deps.run({
    kind: 'gate',
    command: gate.command,
    cwd: ctx.worktree ?? ctx.input.cwd,
    admission,
  });
  if (result.originRefused === true) {
    return failed(
      result.error ?? 'the origin is a local path',
      NEXT_ACTION.originLocal,
      null,
    );
  }
  if (result.stalled === true) {
    return failed(
      result.error ?? 'the pre-push gate stalled',
      NEXT_ACTION.gateStalled,
      null,
    );
  }
  const end = classifyEnd(result);
  const what = admission
    ? `commands.${gate.source} through idd-local-admission`
    : `commands.${gate.source}`;
  if (end.kind === 'no-start') {
    // A gate run by hand would run outside admission, so an admission child
    // that cannot start points at the installation instead.
    return failed(
      describeEnd(what, end),
      admission ? NEXT_ACTION.helperInstallation : NEXT_ACTION.configureGate,
      null,
    );
  }
  if (end.kind === 'signal') {
    return failed(describeEnd(what, end), NEXT_ACTION.fixThenRerun, null);
  }
  if (end.status !== 0) {
    return failed(
      describeEnd(what, end),
      gateFailureAction(admission, end.status),
      end.status,
    );
  }
  const after = checkCleanTree(ctx, 'after');
  if (after !== null) {
    return after;
  }
  return {
    status: 'passed',
    exitStatus: 0,
    reason: `${what} exited 0 and left the working tree clean`,
  };
}

function stepReassert(ctx: Context): StepOutcome {
  const { outcome, branch } = runAssert(ctx);
  if (outcome.status === 'failed') {
    return outcome;
  }
  if (branch !== ctx.branch) {
    return failed(
      `the second claim assert names branch ${branch}, not the claimed branch ${ctx.branch}`,
      NEXT_ACTION.staleClaim,
      0,
    );
  }
  const head = readHead(ctx);
  if (head.failure !== undefined) {
    return head.failure;
  }
  const sha = head.sha;
  if (sha !== ctx.recordedHead) {
    return failed(
      `HEAD moved from ${ctx.recordedHead} to ${sha} while the gate ran`,
      NEXT_ACTION.rerunForHead,
      0,
    );
  }
  const tip = readGit(ctx, [
    'rev-parse',
    '--verify',
    `refs/heads/${ctx.branch}`,
  ]);
  if (!tip.ok) {
    return failed(tip.reason, NEXT_ACTION.readGitError, tip.exitStatus);
  }
  if (tip.stdout.trim() !== ctx.recordedHead) {
    return failed(
      `the tip of ${ctx.branch} is ${tip.stdout.trim()}, not the gated commit ${ctx.recordedHead}`,
      NEXT_ACTION.rerunForHead,
      0,
    );
  }
  const originalAssessment = ctx.scopeAssessment;
  // A report SHA the caller supplied (required for the S-to-M copy, optional
  // otherwise) must still describe the scope after the gate has run. The
  // rerun's own guard already refuses a mismatch; the explicit comparison
  // below is defensive.
  if (
    originalAssessment !== null &&
    ctx.input.expectedScopeSha256 !== undefined &&
    ctx.input.expectedScopeSha256 !== null
  ) {
    const currentScope = stepScope(ctx);
    if (currentScope.status !== 'passed') {
      return failed(
        `the reported scope changed or could not be revalidated before push: ${currentScope.reason}`,
        currentScope.nextAction ?? NEXT_ACTION.scopeAssessmentChanged,
        currentScope.exitStatus,
      );
    }
    if (
      ctx.scopeAssessment?.assessmentSha256 !==
      originalAssessment.assessmentSha256
    ) {
      return failed(
        `the reported scope assessment changed before push: expected ${originalAssessment.assessmentSha256}, read ${ctx.scopeAssessment?.assessmentSha256 ?? 'none'}`,
        NEXT_ACTION.scopeAssessmentChanged,
        0,
      );
    }
  }
  return {
    ...outcome,
    reason: `${outcome.reason}; HEAD and the branch tip are still ${sha}`,
  };
}

function gitMessage(result: CommandResult): string {
  return [result.stderr.trim(), result.stdout.trim()]
    .filter((part) => part !== '')
    .join('\n');
}

function stepPush(ctx: Context): StepOutcome {
  const branch = ctx.branch ?? '';
  const upstream = ctx.deps.run({
    kind: 'git',
    args: [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      `${branch}@{upstream}`,
    ],
    cwd: ctx.worktree ?? ctx.input.cwd,
  });
  const upstreamEnd = classifyEnd(upstream);
  if (upstreamEnd.kind !== 'exit') {
    ctx.pushed = false;
    return failed(
      describeEnd('the upstream check', upstreamEnd),
      NEXT_ACTION.readGitError,
      null,
    );
  }
  const args =
    upstreamEnd.status === 0
      ? ['push', REMOTE_NAME, branch]
      : ['push', '-u', REMOTE_NAME, branch];
  const result = ctx.deps.run({
    kind: 'git',
    args,
    cwd: ctx.worktree ?? ctx.input.cwd,
  });
  const end = classifyEnd(result);
  if (end.kind !== 'exit') {
    ctx.pushed = null;
    return failed(
      `${describeEnd('git push', end)}; the push may or may not have reached the remote`,
      NEXT_ACTION.pushUnknown,
      null,
    );
  }
  const message = gitMessage(result);
  if (end.status !== 0) {
    ctx.pushed = false;
    return failed(
      withDetail(describeEnd('git push', end), message),
      NEXT_ACTION.pushRejected(branch),
      end.status,
    );
  }
  ctx.pushed = true;
  ctx.pushedSha = ctx.recordedHead;
  ctx.pushMessage = message;
  return {
    status: 'passed',
    exitStatus: 0,
    reason: `pushed ${branch} to ${REMOTE_NAME}${upstream.status === 0 ? '' : ' and set its upstream'}`,
  };
}

/**
 * The `gh api` read of the issue comments for the `plan` step: one compact
 * JSON object per line. A body is cut to its first 4096 characters. That
 * holds the blank-body, marker-prefix, and `claimed-by` checks, and it keeps
 * one long issue from exceeding the read's output cap (issue #6112).
 */
const PLAN_BODY_PREFIX_LENGTH = 4096;
export const PLAN_COMMENTS_FILTER = `.[] | {id, html_url, login: .user.login, created_at, body: .body[0:${PLAN_BODY_PREFIX_LENGTH}]} | tojson`;

/** The only endpoint the `plan` read may name: this issue's comments, paged by 100. */
const PLAN_COMMENTS_ENDPOINT =
  /^repos\/\{owner\}\/\{repo\}\/issues\/[1-9][0-9]*\/comments\?per_page=100$/u;

/** A comment the `plan` read returned; `login` is lower-cased. */
interface PlanComment {
  id: number;
  url: string;
  login: string;
  createdAt: string;
  body: string;
}

/** The comment id of a URL that names a comment on `issue`; null otherwise. */
function planCommentIdOf(value: string, issue: number): number | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const fragment = /^#issuecomment-([1-9][0-9]*)$/u.exec(url.hash);
  if (fragment?.[1] === undefined) {
    return null;
  }
  // A pull request comment has `/pull/<n>` here, so it is refused as well.
  if (!url.pathname.endsWith(`/issues/${issue}`)) {
    return null;
  }
  const id = Number(fragment[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** The comments of one `plan` read, or null when a line is not one object. */
function planCommentsOf(stdout: string): PlanComment[] | null {
  const comments: PlanComment[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.trim() === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.id !== 'number' ||
      !Number.isSafeInteger(parsed.id) ||
      typeof parsed.created_at !== 'string'
    ) {
      return null;
    }
    comments.push({
      id: parsed.id,
      url: typeof parsed.html_url === 'string' ? parsed.html_url : '',
      // A comment with no author name is by no trusted login.
      login: typeof parsed.login === 'string' ? parsed.login.toLowerCase() : '',
      createdAt: parsed.created_at,
      body: typeof parsed.body === 'string' ? parsed.body : '',
    });
  }
  return comments;
}

type PlanVerdict =
  | { ok: true; url: string }
  | { ok: false; stop: boolean; reason: string };

/**
 * The `plan` rules of issue #6112, over the comments of one read. A `stop`
 * refusal is one that a new plan comment cannot repair. The rules read the
 * comment's presence, author, position, and kind, and it reads the body only
 * as a bounded prefix, never judging the plan's substance.
 */
function planVerdictOf(input: {
  comments: readonly PlanComment[];
  branch: string;
  trustedLogins: readonly string[];
  commentId: number;
}): PlanVerdict {
  const repair = (reason: string): PlanVerdict => ({
    ok: false,
    stop: false,
    reason,
  });
  // The earliest trusted claimed-by comment that names this branch.
  let firstClaim: PlanComment | null = null;
  let firstClaimAt = Number.POSITIVE_INFINITY;
  for (const comment of input.comments) {
    if (
      !input.trustedLogins.includes(comment.login) ||
      parseClaimComment(comment.body, comment.createdAt)?.branch !==
        input.branch
    ) {
      continue;
    }
    const at = Date.parse(comment.createdAt);
    if (Number.isNaN(at)) {
      return {
        ok: false,
        stop: true,
        reason: `the created time of claimed-by comment ${comment.id} is unreadable`,
      };
    }
    if (at < firstClaimAt) {
      firstClaim = comment;
      firstClaimAt = at;
    }
  }
  if (firstClaim === null) {
    return {
      ok: false,
      stop: true,
      reason: `no trusted claimed-by comment names branch ${input.branch}`,
    };
  }
  const target = input.comments.find(
    (comment) => comment.id === input.commentId,
  );
  if (target === undefined) {
    return repair(
      'the --plan-comment URL does not name a comment on this issue',
    );
  }
  if (!input.trustedLogins.includes(target.login)) {
    return repair('the plan comment is not by a trusted login');
  }
  if (target.body.trim() === '') {
    return repair('the plan comment has no text');
  }
  const leading = target.body.trimStart();
  if (
    operationalMarkerPrefixByStart(target.body) !== null ||
    leading.startsWith(IDD_CLEANUP_EVIDENCE_PREFIX)
  ) {
    return repair('the plan comment is only an IDD marker');
  }
  const digestMarkers = [
    LIVE_STATUS_DIGEST_MARKER,
    LIVE_STATUS_DIGEST_HISTORICAL_MARKER,
    LIVE_STATUS_DIGEST_REPAIR_MARKER,
  ];
  if (digestMarkers.some((marker) => leading.startsWith(marker))) {
    return repair('the plan comment is a live-status digest');
  }
  // The body is cut at PLAN_BODY_PREFIX_LENGTH, so a marker that starts in
  // a longer body may have lost its end: refuse it rather than read a cut.
  if (
    target.body.length >= PLAN_BODY_PREFIX_LENGTH &&
    leading.startsWith('<!--')
  ) {
    return repair(
      'the plan comment starts with a marker and is too long to check; post the plan as prose without a leading marker',
    );
  }
  const at = Date.parse(target.createdAt);
  if (Number.isNaN(at) || at <= firstClaimAt) {
    return repair(
      "the plan comment is not later than the branch's first claimed-by comment",
    );
  }
  return { ok: true, url: target.url };
}

/**
 * Issue #6112: a branch that is not on origin needs a B2 plan comment before
 * its first push. Only `--apply` runs this step. It reads no content, makes
 * no marker, label, claim, or worktree change, and never approves anything.
 */
function stepPlan(ctx: Context): StepOutcome {
  const branch = ctx.branch;
  if (branch === null) {
    return failed('the claimed branch is unknown', NEXT_ACTION.staleClaim);
  }
  const remote = readGit(ctx, ['ls-remote', '--heads', REMOTE_NAME, branch]);
  if (!remote.ok) {
    return failed(remote.reason, NEXT_ACTION.readGitError, remote.exitStatus);
  }
  if (
    remote.stdout
      .split(/\r?\n/u)
      .some((line) => line.trimEnd().endsWith(`\trefs/heads/${branch}`))
  ) {
    return {
      status: 'passed',
      exitStatus: 0,
      reason: `branch ${branch} is on ${REMOTE_NAME}, so the plan comment was not needed`,
    };
  }
  const flag = ctx.input.planComment ?? null;
  if (flag === null) {
    return failed(
      `branch ${branch} is not on ${REMOTE_NAME}, and no --plan-comment was given`,
      NEXT_ACTION.planRepair,
    );
  }
  const commentId = planCommentIdOf(flag, ctx.input.issue);
  if (commentId === null) {
    return failed(
      '--plan-comment is not the URL of a comment on this issue',
      NEXT_ACTION.planRepair,
    );
  }
  if (ctx.trustedLogins === null) {
    return failed(
      'the claim assert printed no trusted marker logins, so the plan comment cannot be checked',
      NEXT_ACTION.stopAndReport,
    );
  }
  const read = readGh(ctx, [
    'api',
    '--paginate',
    '--jq',
    PLAN_COMMENTS_FILTER,
    `repos/{owner}/{repo}/issues/${ctx.input.issue}/comments?per_page=100`,
  ]);
  if (!read.ok) {
    return read.failure;
  }
  const comments = planCommentsOf(read.value);
  if (comments === null) {
    return failed(
      `gh api did not print one comment object per line for issue ${ctx.input.issue}`,
      NEXT_ACTION.stopAndReport,
      0,
    );
  }
  const verdict = planVerdictOf({
    comments,
    branch,
    trustedLogins: ctx.trustedLogins,
    commentId,
  });
  if (!verdict.ok) {
    return failed(
      verdict.reason,
      verdict.stop ? NEXT_ACTION.stopAndReport : NEXT_ACTION.planRepair,
    );
  }
  return {
    status: 'passed',
    exitStatus: 0,
    reason: `the plan comment ${verdict.url} is by a trusted login and follows the first claimed-by comment`,
  };
}

const STEPS: ReadonlyArray<{
  id: ClaimedPushStepId;
  run: (ctx: Context) => StepOutcome;
  /** Steps that run only with `--apply`. */
  applyOnly: boolean;
}> = [
  { id: 'assert', run: stepAssert, applyOnly: false },
  { id: 'location', run: stepLocation, applyOnly: false },
  { id: 'scope', run: stepScope, applyOnly: false },
  { id: 'plan', run: stepPlan, applyOnly: true },
  { id: 'gate', run: stepGate, applyOnly: true },
  { id: 'reassert', run: stepReassert, applyOnly: true },
  { id: 'push', run: stepPush, applyOnly: true },
];

/**
 * Run the seven steps in order, stopping at the first failure. Without
 * `input.apply`, only the claim assert, the location check, and the scope
 * check run. The report always lists all seven steps; the ones not run are
 * `skipped`.
 */
export function runClaimedPush(
  input: ClaimedPushInput,
  deps: ClaimedPushDeps = createProductionDeps(),
): ClaimedPushReport {
  const ctx: Context = {
    input,
    deps,
    worktree: null,
    primary: null,
    branch: null,
    trustedLogins: null,
    recordedHead: null,
    pushed: false,
    pushedSha: null,
    pushMessage: null,
    scopeAssessment: null,
  };
  const steps: ClaimedPushStep[] = [];
  let failedStep: ClaimedPushStepId | null = null;
  for (const step of STEPS) {
    if (failedStep !== null) {
      steps.push({
        id: step.id,
        status: 'skipped',
        reason: `skipped because the ${failedStep} step failed`,
      });
    } else if (step.applyOnly && !input.apply) {
      steps.push({
        id: step.id,
        status: 'skipped',
        reason: 'dry run: --apply was not given',
      });
    } else {
      const outcome = step.run(ctx);
      steps.push({ id: step.id, ...outcome });
      if (outcome.status === 'failed') {
        failedStep = step.id;
      }
    }
  }
  return {
    mode: input.apply ? 'apply' : 'dry-run',
    pushed: ctx.pushed,
    issue: input.issue,
    branch: ctx.branch,
    worktree: ctx.worktree,
    steps,
    ...(ctx.pushed === true && ctx.pushedSha !== null
      ? { pushedSha: ctx.pushedSha, pushMessage: ctx.pushMessage ?? '' }
      : {}),
  };
}

function fromSpawn(result: ReturnType<typeof spawnSync>): CommandResult {
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? '',
    ...(result.error ? { error: result.error.message } : {}),
  };
}

/**
 * The three argument lists the `gh` kind runs: the issue read, the
 * default-branch read, and the paged issue-comments read of the `plan` step
 * (issue #6112). Every other list is refused before any process starts.
 */
function isAllowedGhRead(args: readonly string[]): boolean {
  if (
    args.length === 5 &&
    args[0] === 'issue' &&
    args[1] === 'view' &&
    /^[1-9][0-9]*$/u.test(args[2] ?? '') &&
    args[3] === '--json' &&
    args[4] === 'title,body'
  ) {
    return true;
  }
  if (
    args.length === 5 &&
    args[0] === 'api' &&
    args[1] === '--paginate' &&
    args[2] === '--jq' &&
    args[3] === PLAN_COMMENTS_FILTER &&
    PLAN_COMMENTS_ENDPOINT.test(args[4] ?? '')
  ) {
    return true;
  }
  return sameList(args, REPO_DEFAULT_BRANCH_ARGS);
}

function outputText(value: unknown): string {
  if (typeof value === 'string') return value;
  return Buffer.isBuffer(value) ? value.toString('utf8') : '';
}

/**
 * Run an allowed `gh` read through the repository's `gh` layer. `ghText`
 * takes no directory and runs in this process's directory, the worktree; `gh`
 * resolves the repository from the git remote the worktree shares with the
 * primary checkout.
 */
function runGhRead(args: readonly string[]): CommandResult {
  if (!isAllowedGhRead(args)) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: `the gh kind refuses this argument list: gh ${args.join(' ')}`,
    };
  }
  // The paged comments read gets the paginated timeout and the file's buffer
  // cap (issue #6112); the other reads keep the loop timeout.
  const options =
    args[0] === 'api'
      ? {
          ...GH_TEXT_LOOP_OPTIONS,
          timeout: DEFAULT_GH_PAGINATED_TIMEOUT_MS,
          maxBuffer: MAX_BUFFER_BYTES,
        }
      : GH_TEXT_LOOP_TIMEOUT_OPTIONS;
  try {
    return {
      status: 0,
      signal: null,
      stdout: ghText([...args], options),
      stderr: '',
    };
  } catch (error) {
    const fields = isRecord(error) ? error : {};
    const status = typeof fields.status === 'number' ? fields.status : null;
    const signal =
      typeof fields.signal === 'string' && fields.signal !== ''
        ? fields.signal
        : null;
    return {
      status,
      signal,
      stdout: outputText(fields.stdout),
      stderr: outputText(fields.stderr),
      ...(status === null
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
      ...(isNotDispatchedRefusal(error) ? { notDispatched: true } : {}),
    };
  }
}

/** A child helper's path in the payload's own `scripts/` directory. */
function helperScriptPath(script: string): string {
  return join(resolveBundleRoot(import.meta.dirname), 'scripts', script);
}

/** A child helper missing from the payload: a result with no exit status. */
function missingScript(path: string): CommandResult {
  return {
    status: null,
    signal: null,
    stdout: '',
    stderr: '',
    error: `${path} does not exist`,
  };
}

/** How the production runner starts a gate; `args` is absent for a shell. */
export interface GateSpawn {
  file: string;
  args?: string[];
  options: SpawnSyncOptions;
}

/**
 * The spawn of one gate request. With admission it is
 * `node <admissionScript> -- /bin/sh -c <command>`, the command the last argv
 * element, byte for byte; without it (Windows) the command runs in a shell, as
 * before. Neither form sets `env`, so the child inherits this process's
 * environment as it is, `IDD_LOCAL_ADMISSION` set or unset. There is no
 * timeout, and the gate's stdout goes to this process's stderr so that stdout
 * carries only the report.
 */
export function gateSpawn(
  request: GateRequest,
  admissionScript: string,
): GateSpawn {
  const stdio: SpawnSyncOptions['stdio'] = ['ignore', 2, 2];
  if (!request.admission) {
    return {
      file: request.command,
      options: { cwd: request.cwd, shell: true, stdio },
    };
  }
  return {
    file: process.execPath,
    args: [admissionScript, '--', GATE_SHELL, '-c', request.command],
    options: { cwd: request.cwd, stdio },
  };
}

/** The envelope the stall watchdog prints on stdout (issue #5413). */
interface WatchdogEnvelope {
  kind: 'completed' | 'stalled' | 'refused';
  status: number | null;
  signal: string | null;
  lastOutputAt?: number | null;
  lastOutputLine?: string;
  pendingLine?: string;
  refusal?: 'local-origin' | 'invalid';
  error?: string;
}

/** The last output time for a stall report, or a plain statement if none. */
function stallTime(epochMs: number | null | undefined): string {
  return typeof epochMs === 'number'
    ? new Date(epochMs).toISOString()
    : 'never (the gate printed nothing)';
}

function parseWatchdogEnvelope(stdout: string): WatchdogEnvelope | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
  const last = lines[lines.length - 1];
  if (last === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const kind = (parsed as { kind?: unknown }).kind;
  if (kind !== 'completed' && kind !== 'stalled' && kind !== 'refused') {
    return null;
  }
  return parsed as WatchdogEnvelope;
}

/**
 * The direct gate path (win32, `admission` false) runs through the stall
 * watchdog (issue #5413). The watchdog is a separate process, so this call stays
 * synchronous. The gate's own output reaches the terminal through the watchdog's
 * stderr. A missing watchdog, or one that reports no envelope, is a result with
 * no exit status.
 */
function runWatchedGate(request: GateRequest): CommandResult {
  const script = helperScriptPath(PRE_PUSH_WATCHDOG_SCRIPT);
  if (!existsSync(script)) {
    return missingScript(script);
  }
  const child = spawnSync(process.execPath, [script], {
    input: JSON.stringify({
      command: request.command,
      cwd: request.cwd,
      ...(request.stallWindowMs === undefined
        ? {}
        : { stallWindowMs: request.stallWindowMs }),
    }),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  if (child.error !== undefined) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: `pre-push watchdog could not start: ${child.error.message}`,
    };
  }
  const envelope = parseWatchdogEnvelope(String(child.stdout));
  if (envelope === null) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: 'pre-push watchdog reported no result',
    };
  }
  if (envelope.kind === 'refused' && envelope.refusal === 'local-origin') {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      originRefused: true,
      error: envelope.error,
    };
  }
  if (envelope.kind === 'stalled') {
    const incomplete =
      envelope.pendingLine !== undefined && envelope.pendingLine !== ''
        ? `; incomplete output: ${envelope.pendingLine}`
        : '';
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      stalled: true,
      error: `${envelope.error ?? 'the pre-push gate stalled'}; last output at ${stallTime(envelope.lastOutputAt)}: ${envelope.lastOutputLine ?? ''}${incomplete}`,
    };
  }
  return {
    status: envelope.status,
    signal: envelope.signal,
    stdout: '',
    stderr: '',
    error: envelope.error,
  };
}

/**
 * Run one gate request. The admission script is the payload's own
 * `scripts/idd-local-admission.mjs`, resolved as the other child helpers are;
 * a missing one is a result with no exit status.
 */
export function runGate(
  request: GateRequest,
  admissionScript?: string,
): CommandResult {
  let script = '';
  if (request.admission) {
    script = admissionScript ?? helperScriptPath(LOCAL_ADMISSION_SCRIPT);
    if (!existsSync(script)) {
      return missingScript(script);
    }
  } else {
    return runWatchedGate(request);
  }
  const plan = gateSpawn(request, script);
  return fromSpawn(
    plan.args === undefined
      ? spawnSync(plan.file, plan.options)
      : spawnSync(plan.file, plan.args, plan.options),
  );
}

/**
 * The production runner. It never throws: a failure to resolve or spawn is a
 * result with no exit status, so a refusal always reaches the JSON report.
 */
export function runProductionCommand(request: CommandRequest): CommandResult {
  try {
    if (request.kind === 'gate') {
      return runGate(request);
    }
    if (request.kind === 'gh') {
      return runGhRead(request.args);
    }
    let file = 'git';
    let args: readonly string[] = request.kind === 'git' ? request.args : [];
    let stdin: string | undefined;
    if (request.kind === 'helper') {
      stdin = request.stdin;
      const script = helperScriptPath(request.script);
      if (!existsSync(script)) {
        return missingScript(script);
      }
      file = process.execPath;
      args = [script, ...request.args];
    }
    return fromSpawn(
      spawnSync(file, [...args], {
        cwd: request.cwd,
        encoding: 'utf8',
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        ...(stdin === undefined ? {} : { input: stdin }),
        maxBuffer: MAX_BUFFER_BYTES,
      }),
    );
  } catch (error) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return null;
  }
}

/**
 * Read the effective gate command for one worktree. The policy loaders
 * resolve `.github/idd/config.json` from the directory they are given, so the
 * worktree path is passed explicitly. On `win32` the optional
 * `commands.pre-push-validate-windows` entry is read from the repository's own
 * document only, so a user-global tier can never supply it (#5419). The entry
 * is used when it is usable: non-empty after trimming, free of an upper-case double-brace
 * placeholder token, and not a `replace-me:` placeholder. Otherwise the
 * effective `commands.pre-push-validate` is read, as before: the repository
 * file wins leaf by leaf, and the user-global tier supplies a command the
 * repository omits. A repository policy file that cannot be read refuses
 * before either entry is read.
 */
export function readEffectiveGateCommand(
  worktree: string,
  options: {
    env?: NodeJS.ProcessEnv;
    homedir?: string;
    platform?: NodeJS.Platform;
  } = {},
): GateCommandRead {
  const platform = options.platform ?? process.platform;
  try {
    const loaded = loadLayeredLocalPolicy({
      cwd: worktree,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
    });
    if (loaded.local.diagnostic !== undefined) {
      return {
        ok: false,
        reason: `the repository policy is unreadable: ${loaded.local.diagnostic}`,
      };
    }
    if (platform === 'win32') {
      const windows = usableWindowsGateCommand(loaded.local.config);
      if (windows !== null) {
        return {
          ok: true,
          command: windows,
          source: 'pre-push-validate-windows',
        };
      }
    }
    const commands = loaded.config?.commands;
    const value =
      typeof commands === 'object' && commands !== null
        ? (commands as Record<string, unknown>)['pre-push-validate']
        : undefined;
    if (typeof value !== 'string' || value.trim() === '') {
      return {
        ok: false,
        reason:
          'commands.pre-push-validate is not configured in the effective policy',
      };
    }
    return { ok: true, command: value.trim(), source: 'pre-push-validate' };
  } catch (error) {
    return {
      ok: false,
      reason: `could not read the effective policy: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The repository's own `commands.pre-push-validate-windows`, when usable (#5419). */
function usableWindowsGateCommand(config: unknown): string | null {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return null;
  }
  const commands = (config as { commands?: unknown }).commands;
  if (
    typeof commands !== 'object' ||
    commands === null ||
    Array.isArray(commands)
  ) {
    return null;
  }
  const value = (commands as Record<string, unknown>)[
    'pre-push-validate-windows'
  ];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.startsWith('replace-me:')) return null;
  if (/\{\{[A-Z][A-Z0-9_]*\}\}/u.test(trimmed)) return null;
  return trimmed;
}

/**
 * Read the layered effective policy of the primary checkout: the first record
 * of `git worktree list --porcelain -z` run from the worktree, then the same
 * loader the claim uses, with the primary as its directory. The branch's own
 * copy of the policy is never read. A null policy means no tier has a file.
 * A repository policy file that cannot be read refuses.
 */
export function readPrimaryPolicy(
  worktree: string,
  options: { env?: NodeJS.ProcessEnv; homedir?: string } = {},
): PolicyRead {
  try {
    const list = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: worktree,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_BUFFER_BYTES,
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    if (list.error !== undefined || list.status !== 0) {
      return {
        ok: false,
        reason: withDetail(
          'git worktree list could not be read',
          list.error?.message ?? firstLine(list.stderr ?? ''),
        ),
      };
    }
    const main = parseLocalWorktreeList(list.stdout)[0];
    if (main === undefined || main.path === '' || main.bare) {
      return {
        ok: false,
        reason: 'git worktree list names no primary checkout',
      };
    }
    const loaded = loadLayeredLocalPolicy({
      cwd: main.path,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
    });
    if (loaded.local.diagnostic !== undefined) {
      return {
        ok: false,
        reason: `the repository policy of the primary checkout ${main.path} is unreadable: ${loaded.local.diagnostic}`,
      };
    }
    return { ok: true, policy: loaded.config ?? null };
  } catch (error) {
    return {
      ok: false,
      reason: `could not read the policy of the primary checkout: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * A `readBaseText` built on a command runner: `git ls-tree -z <branch point>
 * -- :(literal)<path>` prints nothing and exits 0 for a path absent there, and `git show
 * <branch point>:<path>` reads a present file. An entry that is not a file
 * (a submodule) is present with no text. Any other git failure is an error.
 */
export function makeBaseTextReader(
  run: CommandRunner,
): ClaimedPushDeps['readBaseText'] {
  return (worktree, branchPoint, path) => {
    const describe = (what: string, result: CommandResult): string => {
      const end = classifyEnd(result);
      return withDetail(
        describeEnd(what, end),
        end.kind === 'exit' ? firstLine(result.stderr) : '',
      );
    };
    const listing = run({
      kind: 'git',
      // `:(literal)` keeps a name such as `:(top)src` from reading as magic.
      args: ['ls-tree', '-z', branchPoint, '--', `:(literal)${path}`],
      cwd: worktree,
    });
    if (listing.status !== 0) {
      return {
        status: 'error',
        reason: describe(`git ls-tree ${branchPoint} -- ${path}`, listing),
      };
    }
    const entry = listing.stdout.split('\0').find((line) => line !== '');
    if (entry === undefined) {
      return { status: 'absent' };
    }
    if (entry.split(/\s/u)[1] !== 'blob') {
      return { status: 'present', text: '' };
    }
    const shown = run({
      kind: 'git',
      args: ['show', `${branchPoint}:${path}`],
      cwd: worktree,
    });
    if (shown.status !== 0) {
      return {
        status: 'error',
        reason: describe(`git show ${branchPoint}:${path}`, shown),
      };
    }
    return { status: 'present', text: shown.stdout };
  };
}

export function createProductionDeps(): ClaimedPushDeps {
  return {
    run: runProductionCommand,
    platform: process.platform,
    realpath: realpathOrNull,
    readGateCommand: (worktree, platform) =>
      readEffectiveGateCommand(worktree, { platform }),
    readPolicy: (worktree) => readPrimaryPolicy(worktree),
    readBaseText: makeBaseTextReader(runProductionCommand),
    parseCandidates: parseCandidateFiles,
  };
}

export function parseArgs(argv: string[]): {
  help: boolean;
  issue: number | null;
  claimId: string | null;
  agentId: string | null;
  nonce: string | null;
  expectedScopeSha256: string | null;
  planComment: string | null;
  apply: boolean;
} {
  const { values, help } = parseCliArgs(argv, CLAIMED_PUSH_FLAG_SPEC);
  const apply = values.apply === true;
  if (help) {
    return {
      help,
      issue: null,
      claimId: null,
      agentId: null,
      nonce: null,
      expectedScopeSha256: null,
      planComment: null,
      apply,
    };
  }
  const issue = parseCanonicalIntegerOrThrow(
    requireFlag(values.issue, '--issue'),
    '--issue',
  );
  const claimId = requireFlag(values['claim-id'], '--claim-id');
  const agentId = requireFlag(values['agent-id'], '--agent-id');
  const nonceValue = values.nonce as string | undefined;
  if (nonceValue !== undefined && nonceValue.trim() === '') {
    throw markCliUsageError(new Error('--nonce must not be empty'));
  }
  const expectedScopeSha256Value = values['expected-scope-sha256'] as
    | string
    | undefined;
  if (
    expectedScopeSha256Value !== undefined &&
    !/^[0-9a-f]{64}$/iu.test(expectedScopeSha256Value.trim())
  ) {
    throw markCliUsageError(
      new Error(
        '--expected-scope-sha256 must be a 64-character SHA-256 hex value',
      ),
    );
  }
  const planCommentValue = values['plan-comment'] as string | undefined;
  if (planCommentValue !== undefined && planCommentValue.trim() === '') {
    throw markCliUsageError(new Error('--plan-comment must not be empty'));
  }
  return {
    help,
    issue,
    claimId,
    agentId,
    nonce: nonceValue?.trim() ?? null,
    expectedScopeSha256: expectedScopeSha256Value?.trim().toLowerCase() ?? null,
    planComment: planCommentValue?.trim() ?? null,
    apply,
  };
}

function printUsage(stdout: { write: (text: string) => unknown }): void {
  stdout.write(
    `Usage:\n  node scripts/claimed-push.mjs --issue <n> --claim-id <id> --agent-id <id> [--nonce <nonce>] [--expected-scope-sha256 <sha256>] [--plan-comment <url>] [--apply]\n\n` +
      'Pushes the claimed branch to origin only after the claim, the worktree\n' +
      'location, the scope check, the plan check, and the configured pre-push\n' +
      'gate have passed in order, then re-checks the claim and the gated commit\n' +
      'just before the push. The seven steps are assert, location, scope, plan,\n' +
      'gate, reassert, and push. The plan step runs only with --apply, and only\n' +
      'when the branch is not on origin: it then needs --plan-comment set to the\n' +
      'URL of a comment on the issue by a trusted login, posted after the\n' +
      "branch's first claimed-by comment. It reads that the comment exists, who\n" +
      'posted it, and when. It reads the body only as a bounded prefix, and\n' +
      'never judges the plan. The scope step runs\n' +
      'audit-authored-issue on the issue body and on\n' +
      'a copy whose leading ## Candidate files section lists the paths the\n' +
      'branch changed since its branch point. A count over a coherent S or M\n' +
      'estimate passes as advisory drift with structured evidence, never a stop;\n' +
      'only the S-to-M copy requires --expected-scope-sha256 at apply, and a\n' +
      'SHA passed is rechecked before the push. Failed findings that no count\n' +
      'explains, and unchecked effort evidence, stop before the gate.\n' +
      'Dry-run is the default: it runs the claim assert, the location check,\n' +
      'and the scope check, skips the plan check, the gate, the second assert,\n' +
      'and the push, and exits 0 when all three pass. --apply runs all seven\n' +
      'steps and pushes\n' +
      'once. The gate runs as idd-local-admission -- /bin/sh -c <gate>\n' +
      '(directly in a shell on Windows). The helper never forces, never\n' +
      'retries, and never creates a commit. --nonce is passed to the claim\n' +
      'check only when given.\n',
  );
}

/**
 * Parse `argv`, run the steps, and write the JSON report to `stdout`. Exits
 * `0` only when no step failed.
 */
export function runCli(
  argv: string[],
  deps: ClaimedPushDeps = createProductionDeps(),
  options: {
    cwd?: string;
    stdout?: { write: (text: string) => unknown };
  } = {},
): HelperCliResult {
  const args = parseArgs(argv);
  const stdout = options.stdout ?? process.stdout;
  if (
    args.help ||
    args.issue === null ||
    args.claimId === null ||
    args.agentId === null
  ) {
    printUsage(stdout);
    return 0;
  }
  const report = runClaimedPush(
    {
      issue: args.issue,
      claimId: args.claimId,
      agentId: args.agentId,
      nonce: args.nonce,
      expectedScopeSha256: args.expectedScopeSha256,
      planComment: args.planComment,
      apply: args.apply,
      cwd: options.cwd ?? process.cwd(),
    },
    deps,
  );
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.steps.some((step) => step.status === 'failed') ? 1 : 0;
}

if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('claimed-push', main);
  } else {
    applyHelperCliOutcomeWhenDisabled(main());
  }
}

function main(): HelperCliResult {
  return runCli(process.argv.slice(2));
}
