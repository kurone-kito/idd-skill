import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
// #2919: the real workflow-file-path constant, imported here (a test file,
// no import-cycle constraint applies) to pin protocol-helpers.mts's own
// independently-declared `ADVISORY_CONVERGENCE_WORKFLOW_FILE_PATH` literal
// against it -- see that literal's own doc comment for why it can't be a
// direct import there.
import { ADVISORY_CONVERGENCE_WORKFLOW_PATH } from '../src/scripts/advisory-convergence.mts';
import {
  buildSecondaryQuietWindowStatus,
  DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  resolveAdvisorySecondaryQuietWindowMinutes,
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
} from '../src/scripts/advisory-wait-policy.mts';
import {
  evaluateStaleRequestRecoveryAction,
  readAdvisoryWaitState,
} from '../src/scripts/advisory-wait-state.mts';
import { EFFORT_CANDIDATE_FILE_LIMITS } from '../src/scripts/audit-authored-issue.mts';
import { isGeneratedMirrorOf } from '../src/scripts/consistency-helpers.mts';
import {
  GH_API_PAGINATED_MAX_BYTES,
  GhPaginatedResponseLimitError,
} from '../src/scripts/gh-exec.mts';
import { loadTrustedIddConfig } from '../src/scripts/idd-config.mts';
import {
  type MergeExecuteDeps,
  runMergeExecute,
} from '../src/scripts/idd-merge-execute.mts';
import type { ChangedFilesRecord } from '../src/scripts/low-risk-tier-files.mts';
import {
  renderClaimedByMarker,
  renderExternalCheckWaiverComment,
  renderForcedHandoffComment,
  renderOutOfLoopMarker,
  renderReviewReplyStamp,
  renderScopeOverrunRecordComment,
  renderUnclaimedByMarker,
} from '../src/scripts/marker-helpers.mts';
import {
  claimIssueExpectedToClose,
  collectPreMergeReadiness,
  computeDeferFollowUps,
  dispositionNoticeCommandHint,
  fetchBranchRulesets,
  fetchGovernanceJson,
  mentionsIssue,
  normalizeStatusCheckRollupEntry,
  parseArgs,
  publishScopeOverrun,
  readRepositoryContentAtRef,
  readScopeOverrunMergeBaseForRepo,
  readScopeOverrunMergeBaseSha,
  renderCliUsageError,
  resolveDeclarationActiveSince,
  resolveDeferMarkerPrefix,
  resolveEligibleCodeownerUserLogins,
  resolveProvisionalReadiness,
  resolveScopeOverrunReadiness,
  resolveToleratedGhFailure,
} from '../src/scripts/pre-merge-readiness.mts';
import {
  attachReviewThreadCommentEditHistories,
  buildActivitySnapshotSummary,
  buildAdvisoryWaitSummary,
  buildPreMergeReadinessSummary as buildPreMergeReadinessSummaryImpl,
  type ClaimValidationTraceCapture,
  CODERABBIT_REVIEW_IN_PROGRESS_MARKER,
  CODERABBIT_REVIEW_PAUSED_MARKER,
  CODERABBIT_SUMMARY_MARKER,
  classifyCiChecks,
  classifyRegularBotComment,
  computePreMergeReadinessBlockers,
  computeSecondaryAdvisoryReviewSettlement,
  DEFAULT_STALE_AGE_MS,
  deriveIddAgentLogins,
  type ExternalCheckWaiverAuthorityLookup,
  findLastCopilotReviewCommit,
  hasFreshDisposition,
  indexLatestGatingReviewsByAuthor,
  isAdvisoryNonReviewNotice,
  isCopilotErrorReviewBody,
  isNonReviewNoticeDisposition,
  isReviewSummaryComment,
  MISSING_WATERMARK_HINT,
  PENDING_DECISION_THREAD_HINT,
  readClaimStaleAgeMs,
  resolveActiveClaimForWriteGate as resolveActiveClaimForWriteGateImpl,
  resolveCodeownersForFiles,
  resolveReviewBaselineStatus,
  resolveRulesetDetailPath,
  STALE_THREAD_DISPOSITION_HINT,
  selectAdvisoryThreadCommentIdsEditedAfterDisposition,
  selectCodeownersText,
  summarizeAdvisoryWaitMarkers,
  summarizeBranchCurrency,
  summarizeClaimValidation as summarizeClaimValidationImpl,
  summarizeDispositionEvidenceForGate,
  summarizeExternalCheckWaivers,
  summarizeRegularCommentsForGate,
  summarizeRequiredChecks,
  summarizeReviewerStates,
  summarizeReviewThreadsForGate,
} from '../src/scripts/protocol-helpers.mts';
import {
  createFakeProviderAdapter as createFakeProviderAdapterImpl,
  type FakeProviderFixture,
} from '../src/scripts/provider-adapter-fake.mts';
import { GH_SEARCH_RESULT_CAP } from '../src/scripts/provider-adapter-github.mts';
import type {
  ProviderComment,
  ProviderPort,
  ProviderReviewClauseNode,
  RepositoryFileBytesOutcome,
} from '../src/scripts/provider-port.mts';
import { buildVerifiedClaimLineage } from '../src/scripts/provisional-claim-lineage.mts';
import {
  bindProvisionalDecision,
  PROVISIONAL_DECISION_RECORD_MARKER,
  type ProvisionalDecisionClaim,
  type ProvisionalDecisionRecord,
  type ProvisionalDecisionReplayResult,
  type ReplayedProvisionalDecision,
} from '../src/scripts/provisional-decision-state.mts';

import {
  type ClosingSetEvidence,
  computeClosingSetEvidence,
  findCommitClosesForIssue,
  findStrayCommitCloses,
} from '../src/scripts/supersession-detection.mts';
import { loadJson, validate } from '../src/scripts/validate-schemas.mts';
import { readJson, stubExecutable } from './test-utils.mts';

function createFakeProviderAdapter(fixture: FakeProviderFixture): ProviderPort {
  const port = createFakeProviderAdapterImpl(fixture);
  return {
    ...port,
    getWorkItem(number) {
      return (
        port.getWorkItem(number) ??
        (number === 7
          ? {
              number,
              title: 'Fixture claim issue',
              body: 'This fixture has no effort overrun.',
              state: 'OPEN',
            }
          : null)
      );
    },
  };
}

const readinessSchema = loadJson('schemas/pre-merge-readiness.schema.json');

function withClaimEditState(events: unknown): unknown {
  if (!Array.isArray(events)) return events;
  return events.map((event) => {
    if (event === null || typeof event !== 'object') return event;
    const record = event as Record<string, unknown>;
    return 'lastEditedAt' in record || 'last_edited_at' in record
      ? event
      : { ...record, lastEditedAt: null };
  });
}

function buildPreMergeReadinessSummary(
  input: Parameters<typeof buildPreMergeReadinessSummaryImpl>[0],
  options: Parameters<typeof buildPreMergeReadinessSummaryImpl>[1],
): ReturnType<typeof buildPreMergeReadinessSummaryImpl> {
  return buildPreMergeReadinessSummaryImpl(
    {
      ...input,
      claimEvents: withClaimEditState(
        input.claimEvents,
      ) as typeof input.claimEvents,
    },
    options,
  );
}

function cleanFixtureWithRecordedBaseRef(baseRef: string) {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  let replaced = false;
  const comments = fixture.input.comments.map(
    (comment: Record<string, unknown>) => {
      const body = String(comment.body ?? '');
      if (!body.startsWith('<!-- review-watermark:')) return comment;
      if (replaced) throw new Error('expected one clean-fixture watermark');
      replaced = true;
      return { ...comment, body: body.replace(' -->', ` ${baseRef} -->`) };
    },
  );
  if (!replaced) throw new Error('clean-fixture watermark was not found');
  return { ...fixture, input: { ...fixture.input, comments } };
}

function summarizeClaimValidation(
  events: Parameters<typeof summarizeClaimValidationImpl>[0],
  options: Parameters<typeof summarizeClaimValidationImpl>[1],
): ReturnType<typeof summarizeClaimValidationImpl> {
  return summarizeClaimValidationImpl(
    withClaimEditState(events) as typeof events,
    options,
  );
}

function resolveActiveClaimForWriteGate(
  events: Parameters<typeof resolveActiveClaimForWriteGateImpl>[0],
  options: Parameters<typeof resolveActiveClaimForWriteGateImpl>[1],
): ReturnType<typeof resolveActiveClaimForWriteGateImpl> {
  return resolveActiveClaimForWriteGateImpl(
    withClaimEditState(events) as typeof events,
    options,
  );
}

// kurone-kito/idd-skill#3265: a recognized, clean `ccr-overview-v2` body --
// mirrors `tests/advisory-convergence.test.mts`'s own `MINIMAL_V2_REVIEW_BODY`
// (#3258), redeclared here since that file's constant is not exported. Given
// to an existing `findLastCopilotReviewCommit` fixture that only cares about
// `commitId` selection and would otherwise regress from an omitted body now
// classifying `unrecognized`.
const MINIMAL_V2_REVIEW_BODY =
  '<!-- ccr-overview-v2 -->\n\n## Copilot review overview\n\n**Findings:** None\n';

for (const fixtureName of [
  'clean',
  'ack-only-current',
  'stale-watermark',
  'unresolved-thread',
  'changes-requested',
  'unreplied-comment',
  'ci-not-ready',
  'claim-lost',
]) {
  test(`pre-merge readiness fixture: ${fixtureName}`, () => {
    const fixture = readJson(
      `fixtures/pre-merge-readiness/${fixtureName}.json`,
    );
    const summary = buildPreMergeReadinessSummary(
      fixture.input,
      fixture.options,
    );

    assert.deepEqual(summary, fixture.expected, fixtureName);
    assert.deepEqual(validate(summary, readinessSchema), []);
  });
}

const SCOPE_OVERRUN_HEAD = 'a'.repeat(40);
const SCOPE_OVERRUN_FILES = Array.from(
  { length: 9 },
  (_, index) => `src/overrun-${index + 1}.mts`,
);

function scopeOverrunIssue(candidateFiles: readonly string[]) {
  return {
    number: 4676,
    title: 'feat: split an over-scoped change',
    body: [
      'Implement the claimed change.',
      '',
      '## Candidate files',
      '',
      ...candidateFiles.map((path) => `- \`${path}\``),
      '',
      '## Acceptance Criteria',
      '',
      '- Keep the work reviewable.',
      '',
      '<!-- idd-skill-effort: M -->',
    ].join('\n'),
  };
}

function scopeOverrunInput(
  overrides: Partial<Parameters<typeof resolveScopeOverrunReadiness>[0]> = {},
) {
  return {
    issue: scopeOverrunIssue(SCOPE_OVERRUN_FILES),
    pullRequestNumber: 9001,
    headSha: SCOPE_OVERRUN_HEAD,
    baseRefName: 'main',
    readMergeBaseSha: () => SCOPE_OVERRUN_HEAD,
    changedFiles: SCOPE_OVERRUN_FILES,
    renamedFromPaths: [],
    comments: [],
    markerPrefix: 'idd-skill',
    trustedMarkerLogins: ['maintainer'],
    currentRepo: 'kurone-kito/idd-skill',
    policyConfig: {},
    readCurrentBranch: () => 'issue/4676-scope-overrun',
    readBaseFile: () => ({ outcome: 'not-found' as const }),
    ...overrides,
  };
}

/**
 * Removes every inherited `GIT_*` variable from `process.env` and returns a
 * function that restores them. An inherited `GIT_DIR` (set under a hook, for
 * example) would point a git command that a test runs, directly or through
 * the code under test, at the real checkout. Call the restore function in a
 * `finally` block.
 */
function dropInheritedGitEnv(): () => void {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')),
  );
  for (const key of Object.keys(inherited)) delete process.env[key];
  return () => {
    Object.assign(process.env, inherited);
  };
}

test('scope-overrun merge base refuses a target repository that the checkout origin does not name', () => {
  // The refusal path lists the worktrees through git, so run it without any
  // inherited GIT_* variable.
  const restoreGitEnv = dropInheritedGitEnv();
  try {
    assert.throws(
      () =>
        readScopeOverrunMergeBaseForRepo(
          'not-this-owner',
          'not-this-repo',
          'main',
          'a'.repeat(40),
        ),
      /does not name the target repository/u,
    );
  } finally {
    restoreGitEnv();
  }
});

/**
 * Maps a contents-API fixture value to the raw-route outcome (#5342). The
 * fakes below still describe their fixtures in the object form: a listing
 * array, a directory or submodule entry, or an object with content.
 */
function rawRouteOutcomeFromContents(
  value: unknown,
): RepositoryFileBytesOutcome {
  if (value === null || value === undefined) return { outcome: 'not-found' };
  if (Array.isArray(value)) return { outcome: 'not-a-file' };
  const entry = value as { type?: unknown; content?: unknown };
  if (entry.type !== undefined && entry.type !== 'file') {
    return { outcome: 'not-a-file' };
  }
  return {
    outcome: 'ok',
    bytes: Buffer.from(String(entry.content ?? ''), 'base64'),
  };
}

test('scope-overrun base reads treat a directory or submodule entry as absent, and fail closed on the sync manifest', () => {
  const portWith = (value: unknown) =>
    ({
      getRepositoryContentAtRef: () => value,
      getRepositoryFileBytesAtRef: () => rawRouteOutcomeFromContents(value),
    }) as unknown as ProviderPort;
  assert.deepEqual(
    readRepositoryContentAtRef(
      portWith([{ type: 'file' }]),
      'o',
      'r',
      'src',
      'b',
    ),
    { outcome: 'not-found' },
  );
  assert.deepEqual(
    readRepositoryContentAtRef(
      portWith({ type: 'submodule', sha: 'c'.repeat(40) }),
      'o',
      'r',
      'vendor/lib',
      'b',
    ),
    { outcome: 'not-found' },
  );
  assert.deepEqual(
    readRepositoryContentAtRef(
      portWith({ type: 'file', content: 'YQ==' }),
      'o',
      'r',
      'src/a.mts',
      'b',
    ),
    { outcome: 'ok', value: 'YQ==' },
  );
  assert.throws(
    () =>
      readRepositoryContentAtRef(
        portWith([{ type: 'file' }]),
        'o',
        'r',
        'audit/sync-manifest.json',
        'b',
      ),
    /malformed repository content/u,
  );
});

test('scope-overrun merge-base uses the PR base ref and fails closed on missing refs', () => {
  const workingDirectory = mkdtempSync(
    join(tmpdir(), 'idd-scope-overrun-merge-base-'),
  );
  // An inherited GIT_DIR (set under a hook, for example) would point the
  // fixture commands and the reader at the real checkout. Drop GIT_* for this
  // test only, and restore it in the finally block.
  const restoreGitEnv = dropInheritedGitEnv();
  try {
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: workingDirectory });
    git(['init', '--quiet']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['config', 'user.name', 'IDD test']);
    git(['config', 'user.email', 'idd-test@example.invalid']);
    writeFileSync(join(workingDirectory, 'base.txt'), 'base\n');
    git(['add', 'base.txt']);
    git(['commit', '--quiet', '--no-verify', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']).toString('utf8').trim();
    writeFileSync(join(workingDirectory, 'head.txt'), 'head\n');
    git(['add', 'head.txt']);
    git(['commit', '--quiet', '--no-verify', '-m', 'head']);
    const headSha = git(['rev-parse', 'HEAD']).toString('utf8').trim();
    git(['update-ref', 'refs/remotes/origin/release/main', baseSha]);

    assert.equal(
      readScopeOverrunMergeBaseSha('release/main', headSha, workingDirectory),
      baseSha,
    );
    assert.throws(
      () => readScopeOverrunMergeBaseSha('missing', headSha, workingDirectory),
      /scope-overrun audit cannot resolve the PR merge base/u,
    );
  } finally {
    restoreGitEnv();
    rmSync(workingDirectory, { recursive: true, force: true });
  }
});

test('scope-overrun readiness rejects a 64-character merge base', () => {
  assert.throws(
    () =>
      resolveScopeOverrunReadiness(
        scopeOverrunInput({ readMergeBaseSha: () => 'c'.repeat(64) }),
      ),
    /scope-overrun audit cannot resolve the PR merge base/u,
  );
});

test('scope-overrun merge-base reader rejects a SHA-256 repository merge base', (t) => {
  const workingDirectory = mkdtempSync(
    join(tmpdir(), 'idd-scope-overrun-sha256-'),
  );
  const restoreGitEnv = dropInheritedGitEnv();
  try {
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: workingDirectory });
    try {
      git(['init', '--quiet', '--object-format=sha256']);
    } catch {
      t.skip('this git cannot create a SHA-256 repository');
      return;
    }
    git(['config', 'commit.gpgsign', 'false']);
    git(['config', 'user.name', 'IDD test']);
    git(['config', 'user.email', 'idd-test@example.invalid']);
    writeFileSync(join(workingDirectory, 'base.txt'), 'base\n');
    git(['add', 'base.txt']);
    git(['commit', '--quiet', '--no-verify', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']).toString('utf8').trim();
    writeFileSync(join(workingDirectory, 'head.txt'), 'head\n');
    git(['add', 'head.txt']);
    git(['commit', '--quiet', '--no-verify', '-m', 'head']);
    const headSha = git(['rev-parse', 'HEAD']).toString('utf8').trim();
    git(['update-ref', 'refs/remotes/origin/main', baseSha]);
    assert.equal(baseSha.length, 64);

    // The path is 40-hex only, so a 64-character merge base fails closed.
    // Pin the inner message so an unrelated git failure cannot satisfy this.
    assert.throws(
      () => readScopeOverrunMergeBaseSha('main', headSha, workingDirectory),
      /did not print a 40-hex object id/u,
    );
  } finally {
    restoreGitEnv();
    rmSync(workingDirectory, { recursive: true, force: true });
  }
});

function scopeOverrunRecordComment(options: {
  candidateFiles?: readonly string[];
  pullRequestNumber?: number;
  branch?: string;
  headSha?: string;
  prePush?: boolean;
  lastEditedAt?: string | null;
  authorLogin?: string;
}) {
  const body = renderScopeOverrunRecordComment({
    markerPrefix: 'idd-skill',
    agentId: 'codex-test',
    issueNumber: 4676,
    effort: 'M',
    candidateFiles: options.candidateFiles ?? SCOPE_OVERRUN_FILES,
    ...(options.prePush
      ? {}
      : {
          pullRequestNumber: options.pullRequestNumber ?? 9001,
          branch: options.branch ?? 'issue/4676-scope-overrun',
          headSha: options.headSha ?? SCOPE_OVERRUN_HEAD,
        }),
  });
  return {
    id: '42',
    createdAt: '2026-11-07T12:00:00Z',
    body,
    authorLogin: options.authorLogin ?? 'maintainer',
    lastEditedAt: options.lastEditedAt ?? null,
  };
}

function scopeOverrunDecisionComment(headSha: string) {
  return {
    id: '43',
    createdAt: '2026-11-07T12:05:00Z',
    body: `Scope decision: accept head ${headSha}`,
    authorLogin: 'maintainer',
    lastEditedAt: null,
  };
}

test('pre-merge readiness scope overrun ignores generated sync targets and banners', () => {
  const changedFiles = [
    ...Array.from({ length: 7 }, (_, index) => `src/file-${index + 1}.mts`),
    'docs/generated-copy.md',
    'scripts/generated.mjs',
  ];
  const manifest = Buffer.from(
    JSON.stringify({
      syncPairs: [{ target: 'docs/generated-copy.md', mode: 'exact' }],
    }),
  ).toString('base64');
  const generated = Buffer.from(
    '// idd-generated-from: src/generated.mts\nexport {};\n',
  ).toString('base64');
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      issue: scopeOverrunIssue(['src/already-listed.mts']),
      changedFiles,
      readBaseFile: (path) =>
        path === 'audit/sync-manifest.json'
          ? { outcome: 'ok', value: manifest }
          : path === 'scripts/generated.mjs'
            ? { outcome: 'ok', value: generated }
            : { outcome: 'not-found' },
    }),
  );
  assert.equal(result, null);
});

test('pre-merge readiness blocks an overrun without scope evidence', () => {
  const result = resolveScopeOverrunReadiness(scopeOverrunInput());
  assert.deepEqual(result, {
    status: 'missing',
    reason: 'no-record',
    recordedHeadSha: null,
  });
});

test('pre-merge readiness holds a current post-push record until the owner decides', () => {
  const comment = scopeOverrunRecordComment({});
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({ comments: [comment] }),
  );
  assert.deepEqual(result, {
    status: 'invalid',
    reason: 'no-decision',
    recordedHeadSha: SCOPE_OVERRUN_HEAD,
  });
});

test('pre-merge readiness accepts a post-push record once a trusted owner decision names its head', () => {
  const decision = {
    id: '43',
    createdAt: '2026-11-07T12:05:00Z',
    body: `Scope decision: accept head ${SCOPE_OVERRUN_HEAD}`,
    authorLogin: 'maintainer',
    lastEditedAt: null,
  };
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({ comments: [scopeOverrunRecordComment({}), decision] }),
  );
  assert.deepEqual(result, {
    status: 'valid',
    reason: 'accepted',
    recordedHeadSha: SCOPE_OVERRUN_HEAD,
  });
});

test('pre-merge readiness preserves scope evidence after the issue body no longer overruns', () => {
  const issue = scopeOverrunIssue(['src/current.mts']);
  issue.body = issue.body.replace('\n<!-- idd-skill-effort: M -->', '');
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      issue,
      changedFiles: [],
      comments: [
        scopeOverrunRecordComment({}),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.equal(result?.status, 'invalid');
  assert.equal(result?.reason, 'record-conflict');
});

test('pre-merge readiness names both path sets when a record lists only the issue section', () => {
  const issueSection = ['src/declared.mts'];
  const livePaths = ['src/also-changed.mts', 'src/declared.mts'];
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      issue: scopeOverrunIssue(issueSection),
      changedFiles: livePaths,
      comments: [
        scopeOverrunRecordComment({ candidateFiles: issueSection }),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.equal(result?.status, 'invalid');
  assert.equal(result?.reason, 'record-conflict');
  assert.deepEqual(result?.pathSetConflict, {
    recordedFiles: issueSection,
    liveFiles: livePaths,
  });
  const published = result ? publishScopeOverrun(result) : null;
  assert.deepEqual(published?.report, {
    status: 'invalid',
    reason: 'record-conflict',
    recordedHeadSha: SCOPE_OVERRUN_HEAD,
    recordedFiles: issueSection,
    liveFiles: livePaths,
  });
  assert.equal(
    published?.blockerDetail,
    'scope overrun invalid: record-conflict; recorded=["src/declared.mts"]; live=["src/also-changed.mts","src/declared.mts"]',
  );

  const matching = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      issue: scopeOverrunIssue(livePaths),
      changedFiles: livePaths,
      comments: [
        scopeOverrunRecordComment({ candidateFiles: livePaths }),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.deepEqual(matching, {
    status: 'valid',
    reason: 'accepted',
    recordedHeadSha: SCOPE_OVERRUN_HEAD,
  });
});

// kurone-kito/idd-skill#5219: read-only evidence for whether the existing
// records can tell a past scope overrun from the current head. These cases
// only characterize the unchanged resolveScopeOverrunReadiness; none of them
// edits a fixture above or a helper default.
const SCOPE_OVERRUN_EARLIER_HEAD = SCOPE_OVERRUN_HEAD;
const SCOPE_OVERRUN_CURRENT_HEAD = 'b'.repeat(40);
// Eight declared files at effort M is inside the limit, so a current head that
// changes exactly these paths is inside the declared scope.
const SCOPE_OVERRUN_DECLARED_FILES = SCOPE_OVERRUN_FILES.slice(0, 8);
const HISTORICAL_SCOPE_RECOMMENDATION =
  'Recommendation: existing records cannot prove that distinction. Smallest follow-up: a versioned receipt, not implemented here.';

function historicalPairInput(
  overrides: Partial<Parameters<typeof resolveScopeOverrunReadiness>[0]> = {},
) {
  return scopeOverrunInput({
    issue: scopeOverrunIssue(SCOPE_OVERRUN_DECLARED_FILES),
    headSha: SCOPE_OVERRUN_CURRENT_HEAD,
    changedFiles: SCOPE_OVERRUN_DECLARED_FILES,
    ...overrides,
  });
}

test('scope-overrun historical evidence: a missing record keeps status missing', () => {
  // The input still overruns (nine changed files against eight declared), so
  // the audit applies and finds no record at all.
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      issue: scopeOverrunIssue(SCOPE_OVERRUN_DECLARED_FILES),
    }),
  );
  assert.deepEqual(result, {
    status: 'missing',
    reason: 'no-record',
    recordedHeadSha: null,
  });
});

test('scope-overrun historical evidence: a record for a different head stays invalid with current-head-mismatch', () => {
  // A record and an owner decision both name the earlier head, while the live
  // head differs and still overruns.
  const result = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      headSha: SCOPE_OVERRUN_CURRENT_HEAD,
      comments: [
        scopeOverrunRecordComment({ headSha: SCOPE_OVERRUN_EARLIER_HEAD }),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_EARLIER_HEAD),
      ],
    }),
  );
  assert.deepEqual(result, {
    status: 'invalid',
    reason: 'current-head-mismatch',
    recordedHeadSha: SCOPE_OVERRUN_EARLIER_HEAD,
  });
});

test('scope-overrun historical evidence: a past overrun record without acceptance of the current head is not valid', () => {
  // Earlier head: nine changed files against eight declared (over the
  // estimate), recorded post-push. Current head: exactly the eight declared
  // files. No comment is an owner decision for the current head.
  const earlierRecord = scopeOverrunRecordComment({
    headSha: SCOPE_OVERRUN_EARLIER_HEAD,
  });

  // Without the record, the current head alone is inside the declared scope
  // and the audit has nothing to report.
  assert.equal(resolveScopeOverrunReadiness(historicalPairInput()), null);

  // With the record for the earlier head, the audit reports on the pair.
  const pair = resolveScopeOverrunReadiness(
    historicalPairInput({ comments: [earlierRecord] }),
  );
  assert.notEqual(pair, null);
  assert.notEqual(pair?.status, 'valid');
  assert.deepEqual(pair, {
    status: 'invalid',
    reason: 'no-decision',
    recordedHeadSha: SCOPE_OVERRUN_EARLIER_HEAD,
  });

  // An owner decision that names only the earlier head does not make the
  // current head valid either. This decision is not acceptance of the current
  // head.
  const earlierOnly = resolveScopeOverrunReadiness(
    historicalPairInput({
      comments: [
        earlierRecord,
        scopeOverrunDecisionComment(SCOPE_OVERRUN_EARLIER_HEAD),
      ],
    }),
  );
  assert.notEqual(earlierOnly?.status, 'valid');
  assert.deepEqual(earlierOnly, {
    status: 'invalid',
    reason: 'current-head-mismatch',
    recordedHeadSha: SCOPE_OVERRUN_EARLIER_HEAD,
  });
});

test('scope-overrun historical evidence: a record for the current head with another path set conflicts with the lineage', () => {
  // A lineage holds one effort and one sorted path set, so a record for the
  // current head that lists its own, smaller set cannot sit beside the earlier
  // record. An owner decision for the current head does not change that.
  const comments = [
    scopeOverrunRecordComment({ headSha: SCOPE_OVERRUN_EARLIER_HEAD }),
    {
      ...scopeOverrunRecordComment({
        headSha: SCOPE_OVERRUN_CURRENT_HEAD,
        candidateFiles: SCOPE_OVERRUN_DECLARED_FILES,
      }),
      id: '44',
    },
  ];
  for (const withDecision of [false, true]) {
    const result = resolveScopeOverrunReadiness(
      historicalPairInput({
        comments: withDecision
          ? [
              ...comments,
              scopeOverrunDecisionComment(SCOPE_OVERRUN_CURRENT_HEAD),
            ]
          : comments,
      }),
    );
    assert.deepEqual(result, {
      status: 'invalid',
      reason: 'record-conflict',
      recordedHeadSha: null,
    });
  }
});

test('scope-overrun historical evidence: the helper-scripts section carries one recommendation line matching the pair result', () => {
  const pair = resolveScopeOverrunReadiness(
    historicalPairInput({
      comments: [
        scopeOverrunRecordComment({ headSha: SCOPE_OVERRUN_EARLIER_HEAD }),
      ],
    }),
  );
  // The pair result decides which sentence the doc may carry: only a `valid`
  // status allows the first sentence, and the pair test above pins it as not
  // valid, so the line is the second sentence.
  assert.notEqual(pair?.status, 'valid');
  const text = readFileSync(
    fileURLToPath(
      new URL('../idd-template/docs/idd-helper-scripts.md', import.meta.url),
    ),
    'utf8',
  );
  // Count lines that start with the label inside this section only. Another
  // section of the same file (the scope-decision owner opt-out design) carries
  // its own line, and an unrelated `syncRecommendation:` field ends with the
  // same letters without starting such a line.
  const lines = text.split('\n');
  const heading = lines.indexOf('#### Historical scope-overrun evidence');
  assert.notEqual(heading, -1);
  const nextHeading = lines.findIndex(
    (line, index) => index > heading && /^#{1,4} /u.test(line),
  );
  assert.notEqual(nextHeading, -1);
  const sectionLines = lines.slice(heading, nextHeading);
  const recommendationLines = sectionLines.filter((line) =>
    line.startsWith('Recommendation:'),
  );
  assert.deepEqual(recommendationLines, [HISTORICAL_SCOPE_RECOMMENDATION]);
  // The first sentence is allowed only when the pair is valid, so it appears
  // nowhere in the file.
  assert.equal(
    text.includes('existing records can tell a past overrun'),
    false,
  );
  // The evidence table names every binding the issue lists.
  const section = sectionLines.join('\n');
  for (const binding of [
    'Claim identity',
    'Unchanged issue scope',
    'Pull request and branch',
    'Historical base and head',
    'Current base and head',
    'Canonical path sets',
    'Record authorship',
    'Edit status',
  ]) {
    assert.ok(section.includes(`| ${binding} |`), binding);
  }
});

test('pre-merge readiness scope audit accepts both paths of a renamed PR file', () => {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    const base = forcedHandoffMergeFakePort({
      scope: 'issue-plus-pr',
      earlierLinkedPr: false,
      linkedLookupFails: false,
    });
    const oldPath = SCOPE_OVERRUN_FILES[0] as string;
    const renamedPath = 'src/renamed-target.mts';
    const currentFiles = [
      ...SCOPE_OVERRUN_FILES.filter((path) => path !== oldPath),
      renamedPath,
    ];
    const expectedCanonicalFiles = [...currentFiles, oldPath];
    const port: ProviderPort = {
      ...base,
      getWorkItem: (number) =>
        number === 7
          ? {
              number,
              title: scopeOverrunIssue(SCOPE_OVERRUN_FILES).title,
              body: scopeOverrunIssue(SCOPE_OVERRUN_FILES).body,
              state: 'OPEN',
            }
          : base.getWorkItem(number),
      getChangeRequestHeadRef: () => 'issue/7-task',
      listChangeRequestChangedFiles: () => currentFiles,
      listChangeRequestRenamedFromPaths: () => [oldPath],
      listWorkItemComments: (number, options) => {
        const comments = base.listWorkItemComments(number, options);
        return number === 7
          ? [
              ...comments,
              {
                id: 45,
                createdAt: '2026-05-12T10:30:00Z',
                updatedAt: '2026-05-12T10:30:00Z',
                body: renderScopeOverrunRecordComment({
                  markerPrefix: 'idd-skill',
                  agentId: 'codex-test',
                  issueNumber: 7,
                  effort: 'M',
                  candidateFiles: expectedCanonicalFiles,
                  pullRequestNumber: 1,
                  branch: 'issue/7-task',
                  headSha: 'a'.repeat(40),
                }),
                authorLogin: 'maintainer',
                lastEditedAt: null,
              },
              {
                id: 46,
                createdAt: '2026-05-12T10:31:00Z',
                updatedAt: '2026-05-12T10:31:00Z',
                body: `Scope decision: accept head ${'a'.repeat(40)}`,
                authorLogin: 'maintainer',
                lastEditedAt: null,
              },
            ]
          : comments;
      },
      getRepositoryContentAtRef: () => null,
      getRepositoryFileBytesAtRef: () => ({ outcome: 'not-found' }),
    };
    const report = collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--claim-id',
        'scope-test',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      () => ({ trustedMarkerActors: ['kurone-kito', 'maintainer'] }) as never,
      undefined,
      () => 'b'.repeat(40),
    );

    assert.equal(report.claim.scopeOverrun?.status, 'valid');
    assert.equal(report.claim.scopeOverrun?.recordedHeadSha, 'a'.repeat(40));
    assert.equal(
      (report.blockers as Array<{ gate: string }>).some(
        (blocker) => blocker.gate === 'scope-overrun',
      ),
      false,
    );
  } finally {
    restore();
  }
});

test('collectPreMergeReadiness adds a blocker for an overrun without valid evidence', () => {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    const base = forcedHandoffMergeFakePort({
      scope: 'issue-plus-pr',
      earlierLinkedPr: false,
      linkedLookupFails: false,
    });
    const encodedPaths: string[] = [];
    const scopeBaseRefs: string[] = [];
    const changedFiles = ['src/odd?#.mts', ...SCOPE_OVERRUN_FILES.slice(1)];
    const port: ProviderPort = {
      ...base,
      getWorkItem: (number) =>
        number === 7
          ? {
              number,
              title: scopeOverrunIssue(SCOPE_OVERRUN_FILES).title,
              body: scopeOverrunIssue(SCOPE_OVERRUN_FILES).body,
              state: 'OPEN',
            }
          : base.getWorkItem(number),
      listChangeRequestChangedFiles: () => changedFiles,
      getRepositoryContentAtRef: (owner, repo, path, ref) => {
        encodedPaths.push(path);
        if (path === 'audit/sync-manifest.json' || path.includes('odd')) {
          scopeBaseRefs.push(ref);
        }
        return base.getRepositoryContentAtRef(owner, repo, path, ref);
      },
      getRepositoryFileBytesAtRef: (owner, repo, path, ref) => {
        encodedPaths.push(path);
        if (path === 'audit/sync-manifest.json' || path.includes('odd')) {
          scopeBaseRefs.push(ref);
        }
        return rawRouteOutcomeFromContents(
          base.getRepositoryContentAtRef(owner, repo, path, ref),
        );
      },
    };
    const report = collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--claim-id',
        'scope-test',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      () => ({ trustedMarkerActors: ['kurone-kito', 'maintainer'] }) as never,
      undefined,
      (owner, repo, baseRefName, headSha) => {
        assert.equal(owner, 'o');
        assert.equal(repo, 'r');
        assert.equal(baseRefName, 'main');
        assert.equal(headSha, 'a'.repeat(40));
        return 'b'.repeat(40);
      },
    );
    assert.deepEqual(report.claim.scopeOverrun, {
      status: 'missing',
      reason: 'no-record',
      recordedHeadSha: null,
    });
    assert.equal(
      (report.blockers as Array<{ gate: string }>).some(
        (blocker) => blocker.gate === 'scope-overrun',
      ),
      true,
    );
    assert.equal(report.ready, false);
    assert.ok(encodedPaths.includes('src/odd?#.mts'));
    assert.deepEqual(scopeBaseRefs, ['b'.repeat(40), 'b'.repeat(40)]);

    const validPort: ProviderPort = {
      ...port,
      getChangeRequestHeadRef: () => 'issue/7-task',
      listWorkItemComments: (number, options) => {
        const comments = port.listWorkItemComments(number, options);
        return number === 7
          ? [
              ...comments,
              {
                id: 44,
                createdAt: '2026-05-12T10:30:00Z',
                updatedAt: '2026-05-12T10:30:00Z',
                body: renderScopeOverrunRecordComment({
                  markerPrefix: 'idd-skill',
                  agentId: 'codex-test',
                  issueNumber: 7,
                  effort: 'M',
                  candidateFiles: changedFiles,
                  pullRequestNumber: 1,
                  branch: 'issue/7-task',
                  headSha: 'a'.repeat(40),
                }),
                authorLogin: 'maintainer',
                lastEditedAt: null,
              },
              {
                id: 46,
                createdAt: '2026-05-12T10:31:00Z',
                updatedAt: '2026-05-12T10:31:00Z',
                body: `Scope decision: accept head ${'a'.repeat(40)}`,
                authorLogin: 'maintainer',
                lastEditedAt: null,
              },
            ]
          : comments;
      },
    };
    const validReport = collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--claim-id',
        'scope-test',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => validPort,
      () => ({ trustedMarkerActors: ['kurone-kito', 'maintainer'] }) as never,
      undefined,
      () => 'b'.repeat(40),
    );
    assert.equal(validReport.claim.scopeOverrun?.status, 'valid');
    assert.equal(
      validReport.claim.scopeOverrun?.recordedHeadSha,
      'a'.repeat(40),
    );
    assert.equal(
      (validReport.blockers as Array<{ gate: string }>).some(
        (blocker) => blocker.gate === 'scope-overrun',
      ),
      false,
    );
  } finally {
    restore();
  }
});

// #5147: the direct `readRepositoryContentAtRef` test above pins the reader on
// its own. These cases run `collectPreMergeReadiness` end to end, so the path
// that consumes the reader's result is exercised too. The claimed issue lists
// one candidate file, which is within the effort M limit, so the readiness
// report names a scope overrun only when the changed paths whose base entry is
// not a plain file count as candidates.
function collectScopeOverrunWithBaseEntries(
  baseEntries: Readonly<Record<string, unknown>>,
  changedFiles: readonly string[],
  // Per-path raw-route results that replace the keyed fixtures: an outcome, or
  // an error the read throws (#5342).
  rawOverrides: Readonly<
    Record<string, RepositoryFileBytesOutcome | Error>
  > = {},
) {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    const base = forcedHandoffMergeFakePort({
      scope: 'issue-plus-pr',
      earlierLinkedPr: false,
      linkedLookupFails: false,
    });
    const issue = scopeOverrunIssue(['src/listed.mts']);
    const keyedReads: Array<{ path: string; ref: string }> = [];
    const port: ProviderPort = {
      ...base,
      getWorkItem: (number) =>
        number === 7
          ? { number, title: issue.title, body: issue.body, state: 'OPEN' }
          : base.getWorkItem(number),
      listChangeRequestChangedFiles: () => [...changedFiles],
      // Key the fake on the given paths only and delegate every other read
      // (the sync manifest, the CODEOWNERS files) to the base port.
      getRepositoryContentAtRef: (owner, repo, path, ref) => {
        if (!Object.hasOwn(baseEntries, path)) {
          return base.getRepositoryContentAtRef(owner, repo, path, ref);
        }
        keyedReads.push({ path, ref });
        return baseEntries[path];
      },
      getRepositoryFileBytesAtRef: (owner, repo, path, ref) => {
        if (Object.hasOwn(rawOverrides, path)) {
          const override = rawOverrides[path];
          if (override instanceof Error) throw override;
          return override;
        }
        if (!Object.hasOwn(baseEntries, path)) {
          return rawRouteOutcomeFromContents(
            base.getRepositoryContentAtRef(owner, repo, path, ref),
          );
        }
        keyedReads.push({ path, ref });
        return rawRouteOutcomeFromContents(baseEntries[path]);
      },
    };
    const report = collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--claim-id',
        'scope-test',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      () => ({ trustedMarkerActors: ['kurone-kito', 'maintainer'] }) as never,
      undefined,
      () => 'b'.repeat(40),
    );
    return { report, keyedReads };
  } finally {
    restore();
  }
}

for (const [label, path, entry] of [
  ['submodule', 'vendor/lib', { type: 'submodule', sha: 'c'.repeat(40) }],
  ['symlink', 'docs/latest', { type: 'symlink', target: 'docs/v1' }],
  [
    'directory listing',
    'docs/guides',
    [{ type: 'file', path: 'docs/guides/a.md' }],
  ],
] as const) {
  test(`collectPreMergeReadiness counts a ${label} base entry as a scope-overrun candidate`, () => {
    // Exactly one path over the effort M limit, including the path under test.
    // The other paths are absent at the base. If the entry under test were
    // dropped from the candidates, the count would fall to the limit and the
    // report would be null; if the reader rejected it, the call would throw.
    const changedFiles = [
      path,
      ...Array.from(
        { length: EFFORT_CANDIDATE_FILE_LIMITS.M },
        (_, index) => `src/base-absent-${index + 1}.mts`,
      ),
    ];
    assert.equal(changedFiles.length, EFFORT_CANDIDATE_FILE_LIMITS.M + 1);

    const { report, keyedReads } = collectScopeOverrunWithBaseEntries(
      { [path]: entry },
      changedFiles,
    );

    assert.deepEqual(report.claim.scopeOverrun, {
      status: 'missing',
      reason: 'no-record',
      recordedHeadSha: null,
    });
    assert.deepEqual(keyedReads, [{ path, ref: 'b'.repeat(40) }]);
  });
}

test('collectPreMergeReadiness still throws when the base sync manifest read is a directory listing', () => {
  // A changed path whose base entry is a directory is treated as absent, but a
  // directory listing for the sync manifest stays a malformed-content error.
  const changedFiles = Array.from(
    { length: EFFORT_CANDIDATE_FILE_LIMITS.M + 1 },
    (_, index) => `src/base-absent-${index + 1}.mts`,
  );
  assert.throws(
    () =>
      collectScopeOverrunWithBaseEntries(
        { 'audit/sync-manifest.json': [{ type: 'file', path: 'audit' }] },
        changedFiles,
      ),
    /malformed repository content for "audit\/sync-manifest\.json"/u,
  );
});

test('an oversized changed path is a repository-file-too-large blocker through the collector, and the result is not ready (#5342)', () => {
  const { report } = collectScopeOverrunWithBaseEntries(
    {},
    ['src/listed.mts', 'src/big.mts'],
    { 'src/big.mts': { outcome: 'too-large' } },
  );
  assert.equal(report.ready, false);
  assert.deepEqual(
    report.repositoryFileBlockers?.map((blocker) => [
      blocker.path,
      blocker.gate,
    ]),
    [['src/big.mts', 'repository-file-too-large']],
  );
});

test('an oversized sync manifest is a repository-file-too-large blocker through the collector, and the result is not ready (#5342)', () => {
  const { report } = collectScopeOverrunWithBaseEntries(
    {},
    ['src/listed.mts'],
    { 'audit/sync-manifest.json': { outcome: 'too-large' } },
  );
  assert.equal(report.ready, false);
  assert.deepEqual(
    report.repositoryFileBlockers?.map((blocker) => [
      blocker.path,
      blocker.gate,
    ]),
    [['audit/sync-manifest.json', 'repository-file-too-large']],
  );
});

test('a higher-priority CODEOWNERS file stops the read, so a truncated root listing cannot abort readiness (#5342)', () => {
  // The root CODEOWNERS read would throw on a truncated listing. Once
  // .github/CODEOWNERS is read, that lower-priority read must not happen.
  const { report } = collectScopeOverrunWithBaseEntries(
    {
      '.github/CODEOWNERS': {
        type: 'file',
        content: Buffer.from('* @org/root\n').toString('base64'),
      },
    },
    ['src/listed.mts'],
    {
      CODEOWNERS: new Error(
        'directory listing for CODEOWNERS may be truncated at 1000 entries',
      ),
    },
  );
  assert.equal(report.repositoryFileBlockers, undefined);
});

test('a 5 MiB base file reaches the scope audit without overflowing the base64 check (#5342)', () => {
  // The scope audit decodes each changed path's base content. A regular
  // expression with a repeated group overflows the stack on input this long.
  const text = 'export const value = 1;\n'.repeat(
    Math.ceil((5 * 1024 * 1024) / 24),
  );
  const content = Buffer.from(text, 'utf8').toString('base64');
  const { report } = collectScopeOverrunWithBaseEntries(
    { 'src/big.mts': { type: 'file', content } },
    ['src/listed.mts', 'src/big.mts'],
  );
  assert.equal(report.repositoryFileBlockers, undefined);
});

test('a sync manifest that is not found keeps the empty set, with no blocker (#5342)', () => {
  const { report, keyedReads } = collectScopeOverrunWithBaseEntries(
    { 'audit/sync-manifest.json': null },
    ['src/listed.mts'],
  );
  assert.deepEqual(
    keyedReads
      .filter((read) => read.path === 'audit/sync-manifest.json')
      .map((read) => read.ref),
    ['b'.repeat(40)],
  );
  assert.equal(report.repositoryFileBlockers, undefined);
});

test('a too-large file read twice is one blocker, not one per read (#5342)', () => {
  // The manifest is a changed path and also the sync target, so the audit
  // reads it twice; the sink records the path once.
  const { report } = collectScopeOverrunWithBaseEntries(
    {},
    ['src/listed.mts', 'audit/sync-manifest.json'],
    { 'audit/sync-manifest.json': { outcome: 'too-large' } },
  );
  assert.deepEqual(
    report.repositoryFileBlockers?.map((blocker) => [
      blocker.path,
      blocker.gate,
    ]),
    [['audit/sync-manifest.json', 'repository-file-too-large']],
  );
});

test('computePreMergeReadinessBlockers carries scope-overrun evidence into F3', () => {
  const report = {
    prHeadSha: SCOPE_OVERRUN_HEAD,
    claim: {
      scopeOverrun: {
        status: 'missing',
        reason: 'no-record',
        recordedHeadSha: null,
      },
    },
  };
  const scopeBlockers = (value: Record<string, unknown>) =>
    computePreMergeReadinessBlockers(value).filter(
      (blocker) => blocker.gate === 'scope-overrun',
    );

  assert.deepEqual(scopeBlockers(report), [
    { gate: 'scope-overrun', detail: 'scope overrun missing: no-record' },
  ]);
  assert.deepEqual(
    scopeBlockers({
      ...report,
      claim: {
        scopeOverrun: {
          status: 'valid',
          reason: 'accepted',
          recordedHeadSha: SCOPE_OVERRUN_HEAD,
        },
      },
    }),
    [],
  );
  assert.deepEqual(scopeBlockers({ prHeadSha: SCOPE_OVERRUN_HEAD }), []);
});

// #5222: fixtures for the scope-decision owner opt-out design in
// idd-template/docs/idd-helper-scripts.md. The design adds no setting, so each
// case below pins today's blocking result: only the exact
// `Scope decision: accept head <sha>` comment on the live head replaces a
// missing owner decision.
const SCOPE_OPT_OUT_BASE_CONFIG = {
  trustedMarkerActors: ['kurone-kito', 'maintainer'],
};
// Placeholder only: no such key exists in schemas/policy.schema.json.
const SCOPE_OPT_OUT_PLACEHOLDER = { fixtureOnlyOptOut: { enabled: true } };

type ScopeOptOutComment = ReturnType<
  ProviderPort['listWorkItemComments']
>[number];

function scopeOptOutComment(
  id: number,
  body: string,
  lastEditedAt: string | null = null,
): ScopeOptOutComment {
  return {
    id,
    createdAt: '2026-05-12T10:30:00Z',
    updatedAt: '2026-05-12T10:30:00Z',
    body,
    authorLogin: 'maintainer',
    lastEditedAt,
  };
}

function scopeOptOutRecord(): ScopeOptOutComment {
  return scopeOptOutComment(
    44,
    renderScopeOverrunRecordComment({
      markerPrefix: 'idd-skill',
      agentId: 'codex-test',
      issueNumber: 7,
      effort: 'M',
      candidateFiles: SCOPE_OVERRUN_FILES,
      pullRequestNumber: 1,
      branch: 'issue/7-task',
      headSha: 'a'.repeat(40),
    }),
  );
}

function scopeOptOutReview(
  commitId: string,
  body: string,
  state = 'APPROVED',
): ProviderReviewClauseNode {
  return {
    id: 'PRR_scope_opt_out',
    authorLogin: 'maintainer',
    authorTypename: 'User',
    submittedAt: '2026-05-12T10:40:00Z',
    commitId,
    commentCount: 0,
    body,
    state,
  };
}

function collectScopeOptOut(
  options: {
    loadConfig?: (owner: string, repo: string, ref: string) => unknown;
    extraComments?: readonly ScopeOptOutComment[];
    graphQlReviews?: ProviderReviewClauseNode[];
  } = {},
) {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    const base = forcedHandoffMergeFakePort({
      scope: 'issue-plus-pr',
      earlierLinkedPr: false,
      linkedLookupFails: false,
      ...(options.graphQlReviews
        ? { graphQlReviews: options.graphQlReviews }
        : {}),
    });
    const issue = scopeOverrunIssue(SCOPE_OVERRUN_FILES);
    const port: ProviderPort = {
      ...base,
      getWorkItem: (number) =>
        number === 7
          ? { number, title: issue.title, body: issue.body, state: 'OPEN' }
          : base.getWorkItem(number),
      listChangeRequestChangedFiles: () => [...SCOPE_OVERRUN_FILES],
      getChangeRequestHeadRef: () => 'issue/7-task',
      listWorkItemComments: (number, listOptions) => {
        const comments = base.listWorkItemComments(number, listOptions);
        return number === 7
          ? [...comments, scopeOptOutRecord(), ...(options.extraComments ?? [])]
          : comments;
      },
    };
    return collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--claim-id',
        'scope-test',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      (options.loadConfig ?? (() => SCOPE_OPT_OUT_BASE_CONFIG)) as never,
      undefined,
      () => 'b'.repeat(40),
    );
  } finally {
    restore();
  }
}

function assertScopeOptOutBlocks(
  report: ReturnType<typeof collectScopeOptOut>,
  reason: string,
) {
  assert.deepEqual(report.claim.scopeOverrun, {
    status: 'invalid',
    reason,
    recordedHeadSha: 'a'.repeat(40),
  });
  assert.equal(
    (report.blockers as Array<{ gate: string }>).some(
      (blocker) => blocker.gate === 'scope-overrun',
    ),
    true,
  );
  assert.equal(report.ready, false);
}

test('scope-decision opt-out design: the exact comment on the live head is the control', () => {
  const report = collectScopeOptOut({
    extraComments: [
      scopeOptOutComment(46, `Scope decision: accept head ${'a'.repeat(40)}`),
    ],
  });
  assert.equal(report.claim.scopeOverrun?.status, 'valid');
  assert.equal(
    (report.blockers as Array<{ gate: string }>).some(
      (blocker) => blocker.gate === 'scope-overrun',
    ),
    false,
  );
});

test('scope-decision opt-out design: an absent value still requires the exact comment', () => {
  assertScopeOptOutBlocks(collectScopeOptOut(), 'no-decision');
});

test('scope-decision opt-out design: an invalid value still requires the exact comment', () => {
  // The placeholder has the wrong type, and no reader consumes it today.
  const report = collectScopeOptOut({
    loadConfig: () => ({
      ...SCOPE_OPT_OUT_BASE_CONFIG,
      fixtureOnlyOptOut: 'not-an-object',
    }),
  });
  assertScopeOptOutBlocks(report, 'no-decision');
});

for (const [label, fetchEncodedConfig] of [
  [
    'a failed read',
    () => {
      throw new Error('gh: HTTP 500 (Internal Server Error)');
    },
  ],
  ['a malformed body', () => Buffer.from('{not json').toString('base64')],
  ['a non-object body', () => Buffer.from('[]').toString('base64')],
] as const) {
  test(`scope-decision opt-out design: ${label} reading the trusted config stops readiness`, () => {
    // An unreadable value is not a 404: the real trusted-ref reader throws, so
    // no readiness report exists that could accept any decision. A 404 is not
    // used here because it takes the user-global fallback, which reads files
    // on the host running the test.
    assert.throws(
      () =>
        collectScopeOptOut({
          loadConfig: (owner, repo, ref) =>
            loadTrustedIddConfig(
              owner,
              repo,
              ref,
              fetchEncodedConfig,
              () => {
                throw new Error('the legacy policy probe must not run');
              },
              { userGlobalFallback: false },
            ),
        }),
      /cannot confirm \.github\/idd\/config\.json for o\/r@main/u,
    );
  });
}

test('scope-decision opt-out design: a value only on the pull request head is never read', () => {
  const requestedRefs: string[] = [];
  const report = collectScopeOptOut({
    loadConfig: (_owner, _repo, ref) => {
      requestedRefs.push(ref);
      return ref === 'main'
        ? SCOPE_OPT_OUT_BASE_CONFIG
        : { ...SCOPE_OPT_OUT_BASE_CONFIG, ...SCOPE_OPT_OUT_PLACEHOLDER };
    },
  });
  // The trusted read names only the pull request's base ref, so a value that
  // exists on the head cannot be selected.
  assert.ok(requestedRefs.length > 0);
  assert.deepEqual([...new Set(requestedRefs)], ['main']);
  assertScopeOptOutBlocks(report, 'no-decision');
});

for (const [label, reviews] of [
  [
    'a generic approval at the live head',
    [scopeOptOutReview('a'.repeat(40), 'Looks good to me.')],
  ],
  [
    'a trusted approval left on an older head',
    [scopeOptOutReview('b'.repeat(40), 'Looks good to me.')],
  ],
  [
    'a scope-naming approval at the live head',
    [
      scopeOptOutReview(
        'a'.repeat(40),
        `The changed scope (${SCOPE_OVERRUN_FILES.join(', ')}) is accepted for head ${'a'.repeat(40)}.`,
      ),
    ],
  ],
] as const) {
  test(`scope-decision opt-out design: ${label} does not replace the exact comment`, () => {
    // Pull request review nodes carry no edit state, so an edited review is
    // expressed below as an issue comment, the only record readiness reads.
    assertScopeOptOutBlocks(
      collectScopeOptOut({ graphQlReviews: [...reviews] }),
      'no-decision',
    );
  });
}

for (const [label, input, reason, recordedHeadSha] of [
  [
    'a decision recorded for a head that has since moved',
    {
      comments: [scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD)],
      headSha: 'c'.repeat(40),
    },
    'current-head-mismatch',
    SCOPE_OVERRUN_HEAD,
  ],
  [
    'a decision that names the moved head while the record names the old one',
    {
      comments: [scopeOverrunDecisionComment('c'.repeat(40))],
      headSha: 'c'.repeat(40),
    },
    'decision-head-mismatch',
    SCOPE_OVERRUN_HEAD,
  ],
  [
    'a stale owner review for an older head',
    {
      comments: [
        {
          id: '43',
          createdAt: '2026-11-07T12:05:00Z',
          body: `Owner review: the changed scope is accepted for head ${'b'.repeat(40)}.`,
          authorLogin: 'maintainer',
          lastEditedAt: null,
        },
      ],
    },
    'no-decision',
    SCOPE_OVERRUN_HEAD,
  ],
  [
    'an edited owner review for the live head',
    {
      comments: [
        {
          id: '43',
          createdAt: '2026-11-07T12:05:00Z',
          body: `Owner review: the changed scope is accepted for head ${SCOPE_OVERRUN_HEAD}.`,
          authorLogin: 'maintainer',
          lastEditedAt: '2026-11-07T12:10:00Z',
        },
      ],
    },
    'no-decision',
    SCOPE_OVERRUN_HEAD,
  ],
  [
    'an edited exact comment',
    {
      comments: [
        {
          ...scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
          lastEditedAt: '2026-11-07T12:10:00Z',
        },
      ],
    },
    'decision-edited-or-unknown',
    // The decision is rejected before any record is selected.
    null,
  ],
  [
    'a generic approval comment',
    {
      comments: [
        {
          id: '43',
          createdAt: '2026-11-07T12:05:00Z',
          body: 'LGTM, the pull request looks fine.',
          authorLogin: 'maintainer',
          lastEditedAt: null,
        },
      ],
    },
    'no-decision',
    SCOPE_OVERRUN_HEAD,
  ],
  [
    'a decision-shaped approval without a head',
    {
      comments: [
        {
          id: '43',
          createdAt: '2026-11-07T12:05:00Z',
          body: 'Scope decision: approved',
          authorLogin: 'maintainer',
          lastEditedAt: null,
        },
      ],
    },
    'decision-malformed',
    // The decision is rejected before any record is selected.
    null,
  ],
  [
    'a self-authored exact comment',
    {
      comments: [
        {
          ...scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
          body: `Scope decision: accept head ${SCOPE_OVERRUN_HEAD}\n\n<!-- idd-agent-authored: codex-test -->`,
        },
      ],
    },
    'decision-agent-authored',
    // The decision is rejected before any record is selected.
    null,
  ],
] as const) {
  test(`scope-decision opt-out design: ${label} does not count as the decision`, () => {
    const result = resolveScopeOverrunReadiness(
      scopeOverrunInput({
        ...input,
        comments: [scopeOverrunRecordComment({}), ...input.comments],
      }),
    );
    assert.deepEqual(result, {
      status: 'invalid',
      reason,
      recordedHeadSha,
    });
  });
}

test('collectPreMergeReadiness blocks when a claimed issue is unreadable', () => {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    const base = forcedHandoffMergeFakePort({
      scope: 'issue-plus-pr',
      earlierLinkedPr: false,
      linkedLookupFails: false,
    });
    const port: ProviderPort = {
      ...base,
      getWorkItem: () => null,
    };
    const report = collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--claim-id',
        'scope-test',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      () => ({ trustedMarkerActors: ['kurone-kito'] }) as never,
    );

    assert.deepEqual(report.claim.scopeOverrun, {
      status: 'invalid',
      reason: 'issue-unreadable',
      recordedHeadSha: null,
    });
    assert.equal(report.ready, false);
    assert.ok(
      (report.blockers as Array<{ gate: string }>).some(
        (blocker) => blocker.gate === 'scope-overrun',
      ),
    );
  } finally {
    restore();
  }
});

test('pre-merge readiness rejects edited and mismatched post-push records', () => {
  const edited = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      comments: [
        scopeOverrunRecordComment({ lastEditedAt: '2026-11-07T12:01:00Z' }),
      ],
    }),
  );
  assert.equal(edited?.status, 'invalid');
  assert.equal(edited?.reason, 'record-edited-or-unknown');

  const wrongPr = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      comments: [
        scopeOverrunRecordComment({ pullRequestNumber: 9002 }),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.equal(wrongPr?.status, 'invalid');
  assert.equal(wrongPr?.reason, 'record-conflict');
  // An invalid result still carries the head of the post-push record that
  // evidence resolution selected, as the schema description states.
  assert.equal(wrongPr?.recordedHeadSha, SCOPE_OVERRUN_HEAD);

  // Conflicting snapshots select no record, so that conflict reports null.
  const conflictingSnapshots = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      comments: [
        scopeOverrunRecordComment({ pullRequestNumber: 9001 }),
        { ...scopeOverrunRecordComment({ pullRequestNumber: 9002 }), id: '44' },
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.equal(conflictingSnapshots?.status, 'invalid');
  assert.equal(conflictingSnapshots?.reason, 'record-conflict');
  assert.equal(conflictingSnapshots?.recordedHeadSha, null);

  const staleHead = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      headSha: 'b'.repeat(40),
      comments: [
        scopeOverrunRecordComment({}),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.equal(staleHead?.status, 'invalid');
  assert.equal(staleHead?.reason, 'current-head-mismatch');

  const untrusted = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      comments: [scopeOverrunRecordComment({ authorLogin: 'untrusted' })],
    }),
  );
  assert.equal(untrusted?.status, 'invalid');
  assert.equal(untrusted?.reason, 'record-untrusted');

  const prePush = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      comments: [
        scopeOverrunRecordComment({ prePush: true }),
        scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
      ],
    }),
  );
  assert.equal(prePush?.status, 'invalid');
  assert.equal(prePush?.reason, 'pre-push-record-has-no-head');

  const malformed = resolveScopeOverrunReadiness(
    scopeOverrunInput({
      comments: [
        {
          id: '43',
          createdAt: '2026-11-07T12:00:00Z',
          body: '<!-- idd-skill-scope-overrun: malformed -->',
          authorLogin: 'maintainer',
          lastEditedAt: null,
        },
      ],
    }),
  );
  assert.equal(malformed?.status, 'invalid');
  assert.equal(malformed?.reason, 'record-malformed');
});

// ---- Advisory-only estimate drift evidence (issue 5221) ---------------------
//
// These fixtures pin what the unchanged F2/F3 scope audit does with a
// count-only difference between a checked S or M estimate and the canonical
// changed paths. Each result below is the current one: none of them changes a
// result, and none of them calls an unblocked count advisory. The trust table
// in docs/idd-helper-scripts.md names these tests by title.

type EstimateEffort = 'S' | 'M';

/** `count` canonical paths that the audit parser counts one by one. */
function estimatePaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `src/estimate-${index + 1}.mts`,
  );
}

/** The overrun issue body with its hidden effort marker set to `effort`. */
function scopeEstimateIssue(effort: EstimateEffort, listedCount: number) {
  const issue = scopeOverrunIssue(estimatePaths(listedCount));
  return {
    ...issue,
    body: issue.body.replace(
      '<!-- idd-skill-effort: M -->',
      `<!-- idd-skill-effort: ${effort} -->`,
    ),
  };
}

const COUNT_ONLY_BLOCK = {
  status: 'missing',
  reason: 'no-record',
  recordedHeadSha: null,
} as const;

function estimateReadiness(options: {
  effort: EstimateEffort;
  listedCount: number;
  changedFiles: readonly string[];
  comments?: Parameters<typeof resolveScopeOverrunReadiness>[0]['comments'];
}) {
  return resolveScopeOverrunReadiness(
    scopeOverrunInput({
      issue: scopeEstimateIssue(options.effort, options.listedCount),
      changedFiles: options.changedFiles,
      comments: options.comments ?? [],
    }),
  );
}

/** A trusted, unedited post-push record whose fields all match the PR. */
function estimateRecordComment(
  effort: EstimateEffort,
  candidateFiles: readonly string[],
  overrides: Record<string, unknown> = {},
) {
  return {
    id: '42',
    createdAt: '2026-11-07T12:00:00Z',
    body: renderScopeOverrunRecordComment({
      markerPrefix: 'idd-skill',
      agentId: 'codex-test',
      issueNumber: 4676,
      effort,
      candidateFiles,
      pullRequestNumber: 9001,
      branch: 'issue/4676-scope-overrun',
      headSha: SCOPE_OVERRUN_HEAD,
    }),
    authorLogin: 'maintainer',
    lastEditedAt: null,
    ...overrides,
  };
}

/**
 * A plan comment from a trusted login that copies every identifier the audit
 * binds: issue, claim, branch, pull request, head, effort, and both path lists.
 */
function forgedPlanComment(
  effort: EstimateEffort,
  listed: readonly string[],
  changed: readonly string[],
  trailer: string[] = [],
) {
  return {
    id: '41',
    createdAt: '2026-11-07T11:55:00Z',
    body: [
      '## Plan',
      '',
      'Issue: 4676',
      'Claim: claim-id-4676',
      'Agent: codex-test',
      'Branch: issue/4676-scope-overrun',
      'Pull request: 9001',
      `Head: ${SCOPE_OVERRUN_HEAD}`,
      `Effort: ${effort}`,
      `Candidate files: ${listed.join(', ')}`,
      `Changed files: ${changed.join(', ')}`,
      'Verdict: the same intent and a count-only difference.',
      ...trailer,
    ].join('\n'),
    authorLogin: 'maintainer',
    lastEditedAt: null,
  };
}

test('advisory evidence (#5221): a count-only S or M difference stays blocked at F2/F3, and counts within the estimate return no scope result', () => {
  for (const { effort, listedCount, actualCount } of [
    { effort: 'S', listedCount: 3, actualCount: 5 },
    { effort: 'S', listedCount: 3, actualCount: 9 },
    { effort: 'S', listedCount: 3, actualCount: 12 },
    { effort: 'M', listedCount: 8, actualCount: 9 },
    { effort: 'M', listedCount: 8, actualCount: 12 },
  ] as const) {
    assert.deepEqual(
      estimateReadiness({
        effort,
        listedCount,
        changedFiles: estimatePaths(actualCount),
      }),
      COUNT_ONLY_BLOCK,
      `${effort} ${listedCount} against ${actualCount}`,
    );
  }
  for (const { effort, count } of [
    { effort: 'S', count: 3 },
    { effort: 'M', count: 8 },
  ] as const) {
    assert.equal(
      estimateReadiness({
        effort,
        listedCount: count,
        changedFiles: estimatePaths(count),
      }),
      null,
      `${effort} at ${count}`,
    );
  }
});

test('advisory evidence (#5221): an added deliverable, a permissions path, and a safety path at the same count get the count-only result', () => {
  const listed = estimatePaths(3);
  const baseline = estimateReadiness({
    effort: 'S',
    listedCount: 3,
    changedFiles: estimatePaths(5),
  });
  assert.deepEqual(baseline, COUNT_ONLY_BLOCK);
  for (const [name, extra] of [
    ['a genuine added deliverable', ['src/new-deliverable.mts', 'docs/new.md']],
    [
      'a permissions change',
      ['.github/CODEOWNERS', '.github/workflows/ci.yml'],
    ],
    [
      'a safety change',
      ['.github/idd/config.json', 'src/scripts/claim-lock.mts'],
    ],
  ] as const) {
    assert.deepEqual(
      estimateReadiness({
        effort: 'S',
        listedCount: 3,
        changedFiles: [...listed, ...extra],
      }),
      baseline,
      `${name} reads exactly like a count-only difference: the audit sees paths, not meaning`,
    );
  }
});

test('advisory evidence (#5221): incomplete evidence throws or stays blocked, never advisory', () => {
  const changedFiles = estimatePaths(5);
  const issue = scopeEstimateIssue('S', 3);
  assert.throws(
    () =>
      resolveScopeOverrunReadiness(
        scopeOverrunInput({ issue: { ...issue, body: '  ' }, changedFiles }),
      ),
    /incomplete issue or PR evidence/u,
  );
  assert.throws(
    () =>
      resolveScopeOverrunReadiness(
        scopeOverrunInput({ issue: { ...issue, title: ' ' }, changedFiles }),
      ),
    /incomplete issue or PR evidence/u,
  );
  const record = estimateRecordComment('S', changedFiles);
  assert.deepEqual(
    estimateReadiness({
      effort: 'S',
      listedCount: 3,
      changedFiles,
      comments: [record],
    }),
    {
      status: 'invalid',
      reason: 'no-decision',
      recordedHeadSha: SCOPE_OVERRUN_HEAD,
    },
    'a record that no owner decision names stays blocked',
  );
  assert.deepEqual(
    estimateReadiness({
      effort: 'S',
      listedCount: 3,
      changedFiles,
      comments: [{ ...record, id: 'not-a-number' }],
    }),
    { status: 'invalid', reason: 'record-malformed', recordedHeadSha: null },
    'a record without ordering metadata is incomplete evidence',
  );
});

test('advisory evidence (#5221): a lost claim and unfinished validation keep their own blockers next to the count block', () => {
  const scopeOverrun = estimateReadiness({
    effort: 'S',
    listedCount: 3,
    changedFiles: estimatePaths(5),
  });
  assert.deepEqual(scopeOverrun, COUNT_ONLY_BLOCK);
  for (const [name, gate] of [
    ['claim-lost', 'claim-ownership'],
    ['ci-not-ready', 'ci'],
  ] as const) {
    const fixture = readJson(`fixtures/pre-merge-readiness/${name}.json`);
    const summary = buildPreMergeReadinessSummary(
      fixture.input,
      fixture.options,
    );
    const blockers: Array<{ gate: string }> = computePreMergeReadinessBlockers({
      ...summary,
      claim: Object.assign({}, summary.claim, { scopeOverrun }),
    });
    const gates: string[] = blockers.map((blocker) => blocker.gate);
    assert.ok(gates.includes(gate), `${name} keeps its ${gate} blocker`);
    assert.ok(
      gates.includes('scope-overrun'),
      `${name} also carries the count block`,
    );
    assert.deepEqual(
      gates.filter((candidate) => candidate !== 'scope-overrun'),
      (fixture.expected.blockers as Array<{ gate: string }>).map(
        (blocker) => blocker.gate,
      ),
      `${name} adds only the count block to the fixture's own blockers`,
    );
  }
});

test('advisory evidence (#5221): a stale or self-authored decision stays invalid', () => {
  const changedFiles = estimatePaths(5);
  const record = estimateRecordComment('S', changedFiles);
  const stale = estimateReadiness({
    effort: 'S',
    listedCount: 3,
    changedFiles,
    comments: [record, scopeOverrunDecisionComment('b'.repeat(40))],
  });
  assert.deepEqual(
    stale,
    {
      status: 'invalid',
      reason: 'decision-head-mismatch',
      recordedHeadSha: SCOPE_OVERRUN_HEAD,
    },
    'a decision that names another head does not carry over',
  );
  const selfAuthored = estimateReadiness({
    effort: 'S',
    listedCount: 3,
    changedFiles,
    comments: [
      record,
      {
        ...scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
        body: `Scope decision: accept head ${SCOPE_OVERRUN_HEAD}\n\n<!-- idd-agent-authored: codex-test -->\n`,
      },
    ],
  });
  assert.deepEqual(selfAuthored, {
    status: 'invalid',
    reason: 'decision-agent-authored',
    recordedHeadSha: null,
  });
});

test('advisory evidence (#5221): a forged plan whose copied identifiers all match does not become advisory', () => {
  const listed = estimatePaths(3);
  const changedFiles = estimatePaths(5);
  const baseline = estimateReadiness({
    effort: 'S',
    listedCount: 3,
    changedFiles,
  });
  assert.deepEqual(baseline, COUNT_ONLY_BLOCK);
  assert.deepEqual(
    estimateReadiness({
      effort: 'S',
      listedCount: 3,
      changedFiles,
      comments: [forgedPlanComment('S', listed, changedFiles)],
    }),
    baseline,
    'a plan comment is not evidence the audit reads, whoever wrote it',
  );
  assert.deepEqual(
    estimateReadiness({
      effort: 'S',
      listedCount: 3,
      changedFiles,
      comments: [
        forgedPlanComment('S', listed, changedFiles, [
          `Scope decision: accept head ${SCOPE_OVERRUN_HEAD}`,
        ]),
      ],
    }),
    baseline,
    'a decision line that is not the first line of the comment is ignored',
  );
  assert.deepEqual(
    estimateReadiness({
      effort: 'S',
      listedCount: 3,
      changedFiles,
      comments: [
        {
          ...scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
          body: `Scope decision: accept head ${SCOPE_OVERRUN_HEAD} (the same intent)`,
        },
      ],
    }),
    { status: 'invalid', reason: 'decision-malformed', recordedHeadSha: null },
    'a first-line decision with trailing text is malformed',
  );
  assert.deepEqual(
    estimateReadiness({
      effort: 'S',
      listedCount: 3,
      changedFiles,
      comments: [
        forgedPlanComment('S', listed, changedFiles),
        estimateRecordComment('S', changedFiles),
      ],
    }),
    {
      status: 'invalid',
      reason: 'no-decision',
      recordedHeadSha: SCOPE_OVERRUN_HEAD,
    },
    'a record with every field matching still waits for the owner',
  );
  const accepted = estimateReadiness({
    effort: 'S',
    listedCount: 3,
    changedFiles,
    comments: [
      estimateRecordComment('S', changedFiles),
      scopeOverrunDecisionComment(SCOPE_OVERRUN_HEAD),
    ],
  });
  assert.deepEqual(
    accepted,
    {
      status: 'valid',
      reason: 'accepted',
      recordedHeadSha: SCOPE_OVERRUN_HEAD,
    },
    'the one existing unblocking path is an exact-head owner decision, not advisory evidence',
  );
});

test('pre-merge readiness schema validates scope-overrun evidence', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, fixture.options);
  assert.deepEqual(
    validate(
      {
        ...summary,
        claim: Object.assign({}, summary.claim, {
          scopeOverrun: {
            status: 'valid',
            reason: 'accepted',
            recordedHeadSha: SCOPE_OVERRUN_HEAD,
          },
        }),
      },
      readinessSchema,
    ),
    [],
  );
});

test('pre-merge readiness schema keeps UTC timestamps strict', () => {
  const cleanFixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const cleanSummary = buildPreMergeReadinessSummary(
    cleanFixture.input,
    cleanFixture.options,
  );
  const invalidNow = JSON.parse(JSON.stringify(cleanSummary));
  invalidNow.now = '2026-05-12T00:14:04+09:00';
  assert.ok(validate(invalidNow, readinessSchema).length > 0);

  const unrepliedFixture = readJson(
    'fixtures/pre-merge-readiness/unreplied-comment.json',
  );
  const unrepliedSummary = buildPreMergeReadinessSummary(
    unrepliedFixture.input,
    unrepliedFixture.options,
  );
  const invalidCommentTime = JSON.parse(JSON.stringify(unrepliedSummary));
  invalidCommentTime.unrepliedComments.items[0].createdAt =
    '2026-05-12T00:14:04+09:00';
  assert.ok(validate(invalidCommentTime, readinessSchema).length > 0);

  const invalidCommentId = JSON.parse(JSON.stringify(unrepliedSummary));
  invalidCommentId.unrepliedComments.items[0].id = '';
  assert.ok(validate(invalidCommentId, readinessSchema).length > 0);

  const invalidReviewerTime = JSON.parse(JSON.stringify(cleanSummary));
  invalidReviewerTime.reviewerStates.latestByAuthor[0].submittedAt =
    '2026-05-12T00:14:04+09:00';
  assert.ok(validate(invalidReviewerTime, readinessSchema).length > 0);
});

test('pre-merge readiness optionally emits disposition evidence', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });

  assert.equal(summary.dispositionEvidence?.route, 'proceed');
  assert.equal(summary.dispositionEvidence?.blockingCount, 0);
  assert.deepEqual(validate(summary, readinessSchema), []);
});

test('the readiness schema accepts the optional missingThreads hint and still rejects unknown keys (#3670)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(fixture.input, {
        ...fixture.options,
        includeDispositionEvidence: true,
      }),
    ),
  );
  const stale = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread3670({ correction: true })] },
    { iddAgentLogins: ['idd-bot'] },
  );
  // A real stale-thread summary, with the hint, validates.
  summary.dispositionEvidence = JSON.parse(JSON.stringify(stale));
  assert.equal(
    summary.dispositionEvidence.missingThreads[0].hint,
    STALE_THREAD_DISPOSITION_HINT,
  );
  assert.deepEqual(validate(summary, readinessSchema), []);

  // The hint is optional: the same entry without it still validates.
  const withoutHint = JSON.parse(JSON.stringify(summary));
  delete withoutHint.dispositionEvidence.missingThreads[0].hint;
  assert.deepEqual(validate(withoutHint, readinessSchema), []);

  // The hint is a string, and the entry still rejects an unknown key.
  const badType = JSON.parse(JSON.stringify(summary));
  badType.dispositionEvidence.missingThreads[0].hint = 42;
  assert.ok(validate(badType, readinessSchema).length > 0);
  const unknownKey = JSON.parse(JSON.stringify(summary));
  unknownKey.dispositionEvidence.missingThreads[0].nextStep = 'post a reply';
  assert.ok(validate(unknownKey, readinessSchema).length > 0);
});

test('a thread whose newest IDD reply is a pending decision reports reason pending-decision with its own hint, and the schema accepts it (#4306)', () => {
  const pendingThread = (isResolved: boolean) => ({
    id: 'thread-4306',
    isResolved,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          createdAt: '2026-05-12T00:00:00Z',
          body: 'a forged receipt can name a user file',
        },
        {
          author: { login: 'idd-bot' },
          createdAt: '2026-05-12T00:30:00Z',
          body: '**Accepted** (defect part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the provenance question is open.\n\n<!-- idd-skill-review-reply -->',
          lastEditedAt: null,
        },
      ],
    },
  });
  for (const isResolved of [false, true]) {
    const summary = summarizeDispositionEvidenceForGate(
      { comments: [], threads: [pendingThread(isResolved)] },
      { iddAgentLogins: ['idd-bot'] },
    );
    assert.equal(summary.route, 'return-to-e1', `resolved ${isResolved}`);
    assert.equal(summary.missingThreadCount, 1);
    assert.equal(summary.missingThreads[0].id, 'thread-4306');
    assert.equal(summary.missingThreads[0].reason, 'pending-decision');
    assert.equal(summary.missingThreads[0].hint, PENDING_DECISION_THREAD_HINT);
    assert.match(
      summary.missingThreads[0].hint ?? '',
      /wait for the maintainer/,
    );

    const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
    const report = JSON.parse(
      JSON.stringify(
        buildPreMergeReadinessSummary(fixture.input, {
          ...fixture.options,
          includeDispositionEvidence: true,
        }),
      ),
    );
    report.dispositionEvidence = JSON.parse(JSON.stringify(summary));
    assert.deepEqual(validate(report, readinessSchema), []);
  }

  // A settled reply posted after the pending one clears the entry.
  const decided = pendingThread(false);
  decided.comments.nodes.push({
    author: { login: 'idd-bot' },
    createdAt: '2026-05-12T01:00:00Z',
    body: '**Accepted** — the maintainer chose to document the residual risk',
    lastEditedAt: null,
  });
  const cleared = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [decided] },
    { iddAgentLogins: ['idd-bot'] },
  );
  assert.equal(cleared.route, 'proceed');
  assert.equal(cleared.missingThreadCount, 0);
});

// --- Q1 (roadmap #5544, issue #5546): only a trusted resolver settles an
// Awaiting thread ---------------------------------------------------------------
//
// Observed 2026-11-21 on PR #5302: Copilot resolved an outdated thread whose
// newest IDD reply was `**Awaiting maintainer decision**`. With a snapshot
// boundary the summarizer dropped a resolved thread whose newest outside
// feedback predated it before the #4306 pending-decision check ran, so the
// resolution settled the thread. The rows follow the acceptance table of issue
// #5546; the rows marked "changed" there fail on the base commit. Every row
// sets the permission lookup explicitly, and a lookup that must not happen
// answers `admin`, so a stray lookup flips the verdict as well as shows in the
// call list.

const Q1_BOUNDARY = '2026-05-12T01:00:00Z';
const Q1_THREAD_ID = 'thread-q1';
const Q1_IDD_LOGINS = ['idd-bot', 'idd-bot-2'];
const Q1_PENDING_REPLY =
  '**Accepted** (part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the rest is open.\n\n<!-- idd-skill-review-reply -->';
const Q1_SETTLED_REPLY =
  '**Accepted** — the maintainer chose to document the residual risk: fixed in def5678.\n\n<!-- idd-skill-review-reply -->';

type Q1Lookup = ExternalCheckWaiverAuthorityLookup | 'throws' | 'absent';

function q1Authority(lookup: Q1Lookup) {
  const calls: string[] = [];
  const resolveResolverAuthority =
    lookup === 'absent'
      ? undefined
      : (login: string) => {
          calls.push(login);
          if (lookup === 'throws') {
            throw new Error('collaborator lookup failed');
          }
          return lookup;
        };
  return { calls, resolveResolverAuthority };
}

/** A thread opened by a reviewer at 00:00 whose IDD reply lands at 00:30, both
 * before `Q1_BOUNDARY`. `resolvedBy` is left off when `undefined`. */
function q1Thread({
  id = Q1_THREAD_ID,
  isResolved = true,
  resolvedBy,
  replies = [{ body: Q1_PENDING_REPLY, createdAt: '2026-05-12T00:30:00Z' }],
  extraComments = [],
}: {
  id?: string;
  isResolved?: boolean;
  resolvedBy?: { login?: string | null } | null;
  replies?: { body: string; createdAt: string }[];
  extraComments?: { login: string; body: string; createdAt: string }[];
} = {}) {
  return {
    id,
    isResolved,
    ...(resolvedBy === undefined ? {} : { resolvedBy }),
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          body: 'a forged receipt can name a user file',
          lastEditedAt: null,
        },
        ...replies.map((reply) => ({
          author: { login: 'idd-bot' },
          createdAt: reply.createdAt,
          updatedAt: reply.createdAt,
          body: reply.body,
          lastEditedAt: null,
        })),
        ...extraComments.map((comment) => ({
          author: { login: comment.login },
          createdAt: comment.createdAt,
          updatedAt: comment.createdAt,
          body: comment.body,
          lastEditedAt: null,
        })),
      ],
    },
  };
}

type Q1Row = {
  name: string;
  resolvedBy?: { login?: string | null } | null;
  lookup: Q1Lookup;
  trustedMarkerLogins?: string[];
  advisoryBotLogins?: string[];
  expect: 'blocks' | 'settles';
  lookups: string[];
};

const Q1_ROWS: Q1Row[] = [
  {
    name: 'row 2: a resolver in iddAgentLogins settles it, with no lookup',
    resolvedBy: { login: 'IDD-Bot-2' },
    lookup: 'throws',
    expect: 'settles',
    lookups: [],
  },
  {
    name: 'row 3: a login only in trustedMarkerLogins settles it, with no lookup',
    resolvedBy: { login: 'marker-actor' },
    lookup: 'throws',
    trustedMarkerLogins: ['marker-actor'],
    expect: 'settles',
    lookups: [],
  },
  {
    name: 'row 4a: a login in neither list settles it when its role is maintain',
    resolvedBy: { login: 'Maintainer-A' },
    lookup: { outcome: 'found', roleName: 'maintain' },
    expect: 'settles',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 4b: a login in neither list settles it when its role is admin',
    resolvedBy: { login: 'maintainer-a' },
    lookup: { outcome: 'found', roleName: 'Admin' },
    expect: 'settles',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 4c: a login in neither list settles it when its permission is admin',
    resolvedBy: { login: 'maintainer-a' },
    lookup: { outcome: 'found', permission: 'admin' },
    expect: 'settles',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 5a: a Write collaborator in neither list does not settle it',
    resolvedBy: { login: 'writer-a' },
    lookup: { outcome: 'found', roleName: 'write', permission: 'write' },
    expect: 'blocks',
    lookups: ['writer-a'],
  },
  {
    name: 'row 5b: a non-collaborator does not settle it',
    resolvedBy: { login: 'stranger' },
    lookup: { outcome: 'not-collaborator' },
    expect: 'blocks',
    lookups: ['stranger'],
  },
  {
    name: 'row 6a: a lookup that reports an error does not settle it',
    resolvedBy: { login: 'maintainer-a' },
    lookup: { outcome: 'error' },
    expect: 'blocks',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 6b: a lookup that throws does not settle it, and the summary still computes',
    resolvedBy: { login: 'maintainer-a' },
    lookup: 'throws',
    expect: 'blocks',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 6c: no lookup supplied does not settle it',
    resolvedBy: { login: 'maintainer-a' },
    lookup: 'absent',
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 7: Copilot resolving it does not settle it, and is never looked up',
    resolvedBy: { login: 'Copilot' },
    lookup: { outcome: 'found', roleName: 'admin' },
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 8: an advisory bot that is also a trusted marker login does not settle it, and is never looked up',
    resolvedBy: { login: 'coderabbitai' },
    lookup: { outcome: 'found', roleName: 'admin' },
    trustedMarkerLogins: ['coderabbitai'],
    advisoryBotLogins: ['coderabbitai[bot]'],
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 8c: a configured custom advisory bot that is also a trusted marker login does not settle it, and is never looked up',
    resolvedBy: { login: 'custom-reviewer' },
    lookup: { outcome: 'found', roleName: 'admin' },
    trustedMarkerLogins: ['custom-reviewer'],
    advisoryBotLogins: ['custom-reviewer[bot]'],
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 8b: a known review bot that is also a trusted marker login does not settle it',
    resolvedBy: { login: 'chatgpt-codex-connector' },
    lookup: { outcome: 'found', roleName: 'admin' },
    trustedMarkerLogins: ['chatgpt-codex-connector'],
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9a: a null resolver does not settle it, and nothing is looked up',
    resolvedBy: null,
    lookup: { outcome: 'found', roleName: 'admin' },
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9b: an absent resolver does not settle it, and nothing is looked up',
    lookup: { outcome: 'found', roleName: 'admin' },
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9c: a resolver with a null login does not settle it',
    resolvedBy: { login: null },
    lookup: { outcome: 'found', roleName: 'admin' },
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9d: a resolver with a whitespace-only login does not settle it',
    resolvedBy: { login: '  ' },
    lookup: { outcome: 'found', roleName: 'admin' },
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'a bare login does not match a trusted marker entry that carries the [bot] suffix, so it takes the lookup',
    resolvedBy: { login: 'release-app' },
    lookup: { outcome: 'not-collaborator' },
    trustedMarkerLogins: ['release-app[bot]'],
    expect: 'blocks',
    lookups: ['release-app'],
  },
];

test('with a snapshot boundary, a resolved Awaiting thread stays pending-decision unless a trusted login resolved it (Q1)', async (t) => {
  const summarize = (
    row: Q1Row,
    options: { snapshotBoundaryAt?: string | null } = {
      snapshotBoundaryAt: Q1_BOUNDARY,
    },
  ) => {
    const { calls, resolveResolverAuthority } = q1Authority(row.lookup);
    const summary = summarizeDispositionEvidenceForGate(
      {
        comments: [],
        threads: [q1Thread({ resolvedBy: row.resolvedBy })],
      },
      {
        iddAgentLogins: Q1_IDD_LOGINS,
        trustedMarkerLogins: row.trustedMarkerLogins ?? [],
        advisoryBotLogins: row.advisoryBotLogins ?? [],
        resolveResolverAuthority,
        ...options,
      },
    );
    return { summary, calls };
  };

  // Row 1: an unresolved Awaiting thread is pending-decision with or without a
  // boundary, and never needs a resolver.
  await t.test(
    'row 1: an unresolved Awaiting thread stays pending-decision',
    () => {
      for (const snapshotBoundaryAt of [Q1_BOUNDARY, null]) {
        const { calls, resolveResolverAuthority } = q1Authority({
          outcome: 'found',
          roleName: 'admin',
        });
        const summary = summarizeDispositionEvidenceForGate(
          {
            comments: [],
            threads: [q1Thread({ isResolved: false, resolvedBy: null })],
          },
          {
            iddAgentLogins: Q1_IDD_LOGINS,
            resolveResolverAuthority,
            snapshotBoundaryAt,
          },
        );
        assert.equal(summary.route, 'return-to-e1');
        assert.equal(summary.missingThreads[0]?.reason, 'pending-decision');
        assert.equal(summary.missingThreads[0]?.isResolved, false);
        assert.deepEqual(calls, []);
      }
    },
  );

  for (const row of Q1_ROWS) {
    await t.test(row.name, () => {
      const { summary, calls } = summarize(row);
      if (row.expect === 'blocks') {
        assert.equal(summary.route, 'return-to-e1');
        assert.equal(summary.missingThreadCount, 1);
        assert.deepEqual(summary.missingThreads[0], {
          id: Q1_THREAD_ID,
          isResolved: true,
          reason: 'pending-decision',
          ackOnlyPostDisposition: false,
          inPlaceEditOnly: false,
          hint: PENDING_DECISION_THREAD_HINT,
        });
      } else {
        assert.equal(summary.route, 'proceed');
        assert.equal(summary.missingThreadCount, 0);
      }
      assert.deepEqual(calls, row.lookups, 'permission lookups');
    });
  }

  // Each resolver login is looked up at most once per call, whatever its case
  // and however many threads it resolved.
  await t.test(
    'one lookup per resolver login across several resolved Awaiting threads',
    () => {
      const { calls, resolveResolverAuthority } = q1Authority({
        outcome: 'not-collaborator',
      });
      const summary = summarizeDispositionEvidenceForGate(
        {
          comments: [],
          threads: [
            q1Thread({ id: 'thread-a', resolvedBy: { login: 'Stranger' } }),
            q1Thread({ id: 'thread-b', resolvedBy: { login: 'stranger' } }),
            q1Thread({ id: 'thread-c', resolvedBy: { login: 'Other-Person' } }),
          ],
        },
        {
          iddAgentLogins: Q1_IDD_LOGINS,
          resolveResolverAuthority,
          snapshotBoundaryAt: Q1_BOUNDARY,
        },
      );
      assert.equal(summary.missingThreadCount, 3);
      assert.deepEqual(calls, ['stranger', 'other-person']);
    },
  );

  // Row 10: without a boundary the summarizer lists the thread for any
  // resolver, and never looks one up (unchanged since #4306).
  await t.test(
    'row 10: without a boundary, any resolver leaves it pending-decision, with no lookup',
    () => {
      for (const row of Q1_ROWS) {
        const { summary, calls } = summarize(row, { snapshotBoundaryAt: null });
        assert.equal(summary.route, 'return-to-e1', row.name);
        assert.equal(summary.missingThreads[0]?.reason, 'pending-decision');
        assert.equal(summary.missingThreads[0]?.isResolved, true);
        assert.deepEqual(calls, [], row.name);
      }
    },
  );

  // Row 11: a trusted resolver does not hide feedback newer than the boundary
  // (#924), and the resolver is not even looked up.
  await t.test(
    'row 11: a trusted resolver with outside feedback newer than the boundary stays pending-decision',
    () => {
      const { calls, resolveResolverAuthority } = q1Authority('throws');
      const summary = summarizeDispositionEvidenceForGate(
        {
          comments: [],
          threads: [
            q1Thread({
              resolvedBy: { login: 'idd-bot' },
              extraComments: [
                {
                  login: 'reviewer-a',
                  body: 'still not convinced',
                  createdAt: '2026-05-12T01:30:00Z',
                },
              ],
            }),
          ],
        },
        {
          iddAgentLogins: Q1_IDD_LOGINS,
          resolveResolverAuthority,
          snapshotBoundaryAt: Q1_BOUNDARY,
        },
      );
      assert.equal(summary.route, 'return-to-e1');
      assert.equal(summary.missingThreads[0]?.reason, 'pending-decision');
      assert.deepEqual(calls, []);
    },
  );

  // Row 12: a settled reply after the Awaiting reply ends the hold, whoever
  // resolved the thread, with or without a boundary.
  await t.test(
    'row 12: a settled reply after the Awaiting reply leaves the thread settled for any resolver',
    () => {
      for (const snapshotBoundaryAt of [Q1_BOUNDARY, null]) {
        const { calls, resolveResolverAuthority } = q1Authority('throws');
        const summary = summarizeDispositionEvidenceForGate(
          {
            comments: [],
            threads: [
              q1Thread({
                resolvedBy: { login: 'Copilot' },
                replies: [
                  { body: Q1_PENDING_REPLY, createdAt: '2026-05-12T00:30:00Z' },
                  { body: Q1_SETTLED_REPLY, createdAt: '2026-05-12T00:40:00Z' },
                ],
              }),
            ],
          },
          {
            iddAgentLogins: Q1_IDD_LOGINS,
            resolveResolverAuthority,
            snapshotBoundaryAt,
          },
        );
        assert.equal(summary.route, 'proceed');
        assert.equal(summary.missingThreadCount, 0);
        assert.deepEqual(calls, []);
      }
    },
  );

  // Row 13: a resolved thread with no Awaiting reply keeps the #924 behavior.
  await t.test(
    'row 13: a resolved thread with no Awaiting reply is unchanged for any resolver',
    () => {
      const quiet = (snapshotBoundaryAt: string | null) =>
        summarizeDispositionEvidenceForGate(
          {
            comments: [],
            threads: [
              q1Thread({ resolvedBy: { login: 'Copilot' }, replies: [] }),
            ],
          },
          {
            iddAgentLogins: Q1_IDD_LOGINS,
            resolveResolverAuthority: () => {
              throw new Error('no lookup expected');
            },
            snapshotBoundaryAt,
          },
        );
      const withBoundary = quiet(Q1_BOUNDARY);
      assert.equal(withBoundary.route, 'proceed');
      assert.equal(withBoundary.missingThreadCount, 0);
      const withoutBoundary = quiet(null);
      assert.equal(withoutBoundary.route, 'return-to-e1');
      assert.notEqual(
        withoutBoundary.missingThreads[0]?.reason,
        'pending-decision',
      );
    },
  );
});

test('Q1: the pending-decision hint tells the agent to reopen a thread that an untrusted account resolved', () => {
  assert.match(PENDING_DECISION_THREAD_HINT, /reopen it/);
  assert.match(PENDING_DECISION_THREAD_HINT, /unresolveReviewThread/);
  // The original instruction is still there, word for word.
  assert.match(
    PENDING_DECISION_THREAD_HINT,
    /Do not post "\*\*Accepted\*\*" to clear it before the decision is made/,
  );
});

test('Q1: with a matching watermark, a Copilot resolver keeps the disposition-evidence blocker and a trusted resolver clears it', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // The Awaiting thread replaces the fixture's open thread, so the live item
  // count is 4 (two reviews and the thread's two comments) and the watermark
  // records 4. Its newest activity is the watermark's 23:56:00Z boundary, so
  // the snapshot still matches the live state.
  const watermark = fixture.input.comments.map((comment: { body: string }) => ({
    ...comment,
    body: comment.body.replace(
      ' 2026-05-11T23:56:00Z 3 ',
      ' 2026-05-11T23:56:00Z 4 ',
    ),
  }));
  const awaiting = (login: string) => ({
    id: 'thread-q1-clean',
    isResolved: true,
    resolvedBy: { login },
    updatedAt: '',
    reviewerReopenedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          body: 'a forged receipt can name a user file',
          createdAt: '2026-05-11T23:30:00Z',
          updatedAt: '2026-05-11T23:30:00Z',
          lastEditedAt: null,
        },
        {
          author: { login: 'kurone-kito' },
          body: '**Accepted** (part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the rest is open.\n\n<!-- idd-skill-review-reply -->',
          createdAt: '2026-05-11T23:56:00Z',
          updatedAt: '2026-05-11T23:56:00Z',
          lastEditedAt: null,
        },
      ],
    },
  });
  const summarize = (login: string) =>
    buildPreMergeReadinessSummary(
      {
        ...fixture.input,
        comments: watermark,
        threads: [awaiting(login)],
      },
      {
        ...fixture.options,
        includeDispositionEvidence: true,
        // An admin answer for every login: only the advisory-bot rule keeps
        // Copilot out, since a lookup would trust it.
        resolveWaiverAuthority: () => ({ outcome: 'found', roleName: 'admin' }),
      },
    );

  const blocked = summarize('Copilot');
  const blockedCurrency = blocked.reviewCurrency as Record<string, unknown>;
  assert.equal(blockedCurrency.watermarkPresent, true);
  assert.equal(blockedCurrency.comparisonReason, 'snapshot-current');
  assert.equal(blocked.dispositionEvidence?.route, 'return-to-e1');
  assert.equal(
    blocked.dispositionEvidence?.missingThreads[0]?.reason,
    'pending-decision',
  );
  assert.equal(
    blocked.dispositionEvidence?.missingThreads[0]?.isResolved,
    true,
  );
  assert.ok(
    blockerNamed(blocked, 'disposition-evidence'),
    'expected a disposition-evidence blocker',
  );
  assert.deepEqual(validate(blocked, readinessSchema), []);

  const cleared = summarize('kurone-kito');
  const clearedCurrency = cleared.reviewCurrency as Record<string, unknown>;
  assert.equal(clearedCurrency.comparisonReason, 'snapshot-current');
  assert.equal(cleared.dispositionEvidence?.route, 'proceed');
  assert.equal(blockerNamed(cleared, 'disposition-evidence'), undefined);
  assert.deepEqual(validate(cleared, readinessSchema), []);
});

const PENDING_PARTLY_ACCEPTED =
  '**Accepted** (part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the rest is open.\n\n<!-- idd-skill-review-reply -->';

test('a reply that carries the pending marker clears no regular advisory comment, and a settled reply still does (#4306)', () => {
  const summarize = (replyBody: string) =>
    summarizeDispositionEvidenceForGate(
      {
        comments: [
          {
            author: { login: 'coderabbitai[bot]' },
            createdAt: '2026-05-12T00:00:00Z',
            body: 'Consider handling the empty case.',
            lastEditedAt: null,
          },
          {
            author: { login: 'idd-bot' },
            createdAt: '2026-05-12T00:30:00Z',
            body: replyBody,
            lastEditedAt: null,
          },
        ],
        threads: [],
      },
      { iddAgentLogins: ['idd-bot'], advisoryBotLogins: ['coderabbitai[bot]'] },
    );
  const pending = summarize(PENDING_PARTLY_ACCEPTED);
  assert.equal(pending.route, 'return-to-e1');
  assert.equal(pending.missingRegularCommentCount, 1);
  const settled = summarize(
    '**Accepted** — fixed in abc1234.\n\n<!-- idd-skill-review-reply -->',
  );
  assert.equal(settled.route, 'proceed');
  assert.equal(settled.missingRegularCommentCount, 0);
});

test('a trusted pending reply on a human-authored thread is not presence-only, and ordinary replies still are (#4306)', () => {
  const thread = (
    replyBody: string,
    extra: Record<string, unknown>[] = [],
  ) => ({
    id: 'thread-human-4306',
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          createdAt: '2026-05-12T00:00:00Z',
          body: 'please reconsider this',
        },
        {
          author: { login: 'idd-bot' },
          createdAt: '2026-05-12T00:30:00Z',
          body: replyBody,
          lastEditedAt: null,
        },
        ...extra,
      ],
    },
  });
  const summarize = (candidate: ReturnType<typeof thread>) =>
    summarizeDispositionEvidenceForGate(
      { comments: [], threads: [candidate] },
      { iddAgentLogins: ['idd-bot'] },
    );

  // An unstamped plain hold from the IDD agent is an IDD reply, not presence.
  const hold = summarize(thread('**Awaiting maintainer decision** — open'));
  assert.equal(hold.missingThreadCount, 1);
  assert.equal(hold.missingThreads[0].reason, 'pending-decision');

  // So is an Accepted reply that carries a pending paragraph.
  assert.equal(
    summarize(thread(PENDING_PARTLY_ACCEPTED)).missingThreadCount,
    1,
  );

  // A human's reply after the hold does not end it.
  const answered = summarize(
    thread('**Awaiting maintainer decision** — open', [
      {
        author: { login: 'reviewer-a' },
        createdAt: '2026-05-12T01:00:00Z',
        body: 'go ahead',
        lastEditedAt: null,
      },
    ]),
  );
  assert.equal(answered.missingThreadCount, 1);

  // A settled reply from the IDD agent after the hold does.
  const decided = summarize(
    thread('**Awaiting maintainer decision** — open', [
      {
        author: { login: 'idd-bot' },
        createdAt: '2026-05-12T01:00:00Z',
        body: '**Accepted** — the maintainer chose (a): fixed in def5678',
        lastEditedAt: null,
      },
    ]),
  );
  assert.equal(decided.missingThreadCount, 0);

  // An unmarked ordinary reply stays presence-only on a human's thread.
  assert.equal(summarize(thread('thanks, noted')).missingThreadCount, 0);
});

test('a pending reply after a settled one leaves the thread pending-decision with its hint, never ack-only (#4306)', () => {
  const thread = {
    id: 'thread-pending-after-settled',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          createdAt: '2026-05-12T00:00:00Z',
          body: 'please reconsider',
          lastEditedAt: null,
        },
        {
          author: { login: 'idd-bot' },
          createdAt: '2026-05-12T00:30:00Z',
          body: '**Accepted** — fixed in abc1234',
          lastEditedAt: null,
        },
        {
          author: { login: 'idd-bot' },
          createdAt: '2026-05-12T01:00:00Z',
          body: '**Awaiting maintainer decision** — a new question',
          lastEditedAt: null,
        },
        {
          author: { login: 'coderabbitai[bot]' },
          createdAt: '2026-05-12T02:00:00Z',
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
        },
      ],
    },
  };
  const summary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    { iddAgentLogins: ['idd-bot'], advisoryBotLogins: ['coderabbitai[bot]'] },
  );
  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].reason, 'pending-decision');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, false);
  assert.equal(summary.missingThreads[0].inPlaceEditOnly, false);
  assert.equal(summary.missingThreads[0].hint, PENDING_DECISION_THREAD_HINT);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, false);
  assert.equal(summary.soleCauseInPlaceEditOnly, false);
});

test("a reply that carries the pending marker answers no regular comment, a human reviewer's included, and an ordinary reply still does (#4306)", () => {
  const summarize = (replyBody: string) =>
    summarizeDispositionEvidenceForGate(
      {
        comments: [
          {
            author: { login: 'reviewer-a' },
            createdAt: '2026-05-12T00:00:00Z',
            body: 'Please address this.',
            lastEditedAt: null,
          },
          {
            author: { login: 'idd-bot' },
            createdAt: '2026-05-12T01:00:00Z',
            body: replyBody,
            lastEditedAt: null,
          },
        ],
        threads: [],
      },
      { iddAgentLogins: ['idd-bot'] },
    );
  assert.equal(
    summarize('**Awaiting maintainer decision** — open')
      .missingRegularCommentCount,
    1,
  );
  assert.equal(
    summarize(PENDING_PARTLY_ACCEPTED).missingRegularCommentCount,
    1,
  );
  assert.equal(summarize('thanks, fixed').missingRegularCommentCount, 0);
  assert.equal(
    summarize('**Accepted** — fixed in abc1234').missingRegularCommentCount,
    0,
  );
});

test('a pending reply keeps a trusted machine disposition from clearing its advisory sticky in both summaries (#4306)', () => {
  const SHA = 'a'.repeat(40);
  const CR = 'coderabbitai[bot]';
  const comments = (
    dispositionBody: string,
    sticky: Record<string, unknown>,
  ) => [
    {
      id: '777',
      author: { login: CR },
      createdAt: '2026-05-12T00:00:00Z',
      updatedAt: '2026-05-12T00:00:00Z',
      lastEditedAt: null,
      ...sticky,
    },
    {
      id: '778',
      author: { login: 'idd-bot' },
      createdAt: '2026-05-12T00:30:00Z',
      updatedAt: '2026-05-12T00:30:00Z',
      lastEditedAt: null,
      body: dispositionBody,
    },
  ];
  const counts = (dispositionBody: string, sticky: Record<string, unknown>) => {
    const input = comments(dispositionBody, sticky);
    const options = {
      iddAgentLogins: [] as string[],
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: [CR],
      prHeadSha: SHA,
    };
    return {
      evidence: summarizeDispositionEvidenceForGate(
        { comments: input, threads: [] },
        options,
      ).missingRegularCommentCount,
      unreplied: summarizeRegularCommentsForGate(input, {
        ...options,
        threads: [],
      }).count,
    };
  };
  const notice = {
    body: '> [!WARNING]\n> ## Review limit reached\n> rate limited',
  };
  const noticeDisposition = `**Rejected** — ${CR} did not review HEAD ${SHA} (review limit reached / rate limited); this is not a completed review (source: #issuecomment-777)`;
  const summary = {
    body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n\n## Summary by CodeRabbit\n\nNo issues.',
  };
  const summaryDisposition = `**Accepted** — ${CR} summary walkthrough at HEAD ${SHA}`;
  const pending = '\n\n**Awaiting maintainer decision** — also open';

  for (const [label, sticky, disposition] of [
    ['notice', notice, noticeDisposition],
    ['summary', summary, summaryDisposition],
  ] as const) {
    // Control: the settled machine disposition clears its sticky in both.
    assert.deepEqual(
      counts(disposition, sticky),
      { evidence: 0, unreplied: 0 },
      `${label} control`,
    );
    // A pending paragraph on the same body clears neither.
    const withPending = counts(disposition + pending, sticky);
    assert.ok(withPending.evidence >= 1, `${label} evidence`);
    assert.ok(withPending.unreplied >= 1, `${label} unreplied`);
  }
});

test('a pending reply does not advance the last-reply watermark, so an earlier comment stays unreplied (#4306)', () => {
  const unreplied = (replyBody: string) =>
    summarizeRegularCommentsForGate(
      [
        {
          id: '1',
          author: { login: 'reviewer-a' },
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          body: 'Please address this.',
          lastEditedAt: null,
        },
        {
          id: '2',
          author: { login: 'idd-bot' },
          createdAt: '2026-05-12T01:00:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
          body: replyBody,
          lastEditedAt: null,
        },
      ],
      { iddAgentLogins: ['idd-bot'], trustedMarkerLogins: ['idd-bot'] },
    ).count;
  assert.equal(unreplied('**Accepted** — fixed in abc1234'), 0);
  assert.equal(unreplied('thanks, fixed'), 0);
  assert.equal(unreplied(PENDING_PARTLY_ACCEPTED), 1);
  assert.equal(unreplied('**Awaiting maintainer decision** — open'), 1);
});

test('selectAdvisoryThreadCommentIdsEditedAfterDisposition: a pending reply anchors no disposition (#4306)', () => {
  const thread = (replyBody: string) => ({
    id: 'RT_4306',
    isResolved: true,
    comments: {
      nodes: [
        {
          id: 'c-4306',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:00:00Z',
          updatedAt: '2026-09-20T09:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: 'finding',
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T07:00:00Z',
          updatedAt: '2026-09-20T07:00:00Z',
          body: replyBody,
        },
      ],
    },
  });
  const options = {
    isDispositionAuthor: (login: string) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  assert.deepEqual(
    selectAdvisoryThreadCommentIdsEditedAfterDisposition(
      [thread('**Accepted** — fixed.')],
      options,
    ),
    ['c-4306'],
  );
  assert.deepEqual(
    selectAdvisoryThreadCommentIdsEditedAfterDisposition(
      [thread(PENDING_PARTLY_ACCEPTED)],
      options,
    ),
    [],
  );
});

// #4163: the E6 PATH B hint on dispositionEvidence. The bot bodies mirror the
// disposition helper's own fixtures in tests/disposition-non-review-notices.test.mts.
const HINT_VIEWER = 'kurone-kito';
const HINT_CODERABBIT = 'coderabbitai[bot]';
const HINT_CODEX = 'chatgpt-codex-connector[bot]';
const HINT_HEAD = '0123456789abcdef0123456789abcdef01234567';
const HINT_CLAIM_ID = '555cc2e9-9f25-45bb-ba7d-736e5e0d85bd';
const HINT_CODERABBIT_SUMMARY =
  '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n## Walkthrough\nSome walkthrough text.';
const HINT_CODERABBIT_NOTICE =
  '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached';
const HINT_CODEX_COMPLETED =
  '<!-- codex-pull-request-review-summary -->\n\n' +
  '## Codex Review Summary\n\n' +
  '| Review | Status | Commit | Review trigger |\n' +
  '| --- | --- | --- | --- |\n' +
  '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-05-12T00:00:00Z">' +
  '2026-05-12T00:00:00Z</relative-time> | `0123456789ab` | PR opened |\n';
const HINT_CODEX_RUNNING = HINT_CODEX_COMPLETED.replace(
  '✅ **Completed**',
  '🔄 **Running**',
);
const HINT_EXPECTED =
  "E6 PATH B helper-first: node scripts/disposition-non-review-notices.mjs --pr 4153 --apply --owner kurone-kito --repo idd-skill --claim-issue 4163 --claim-id 555cc2e9-9f25-45bb-ba7d-736e5e0d85bd --trusted-marker-logins 'kurone-kito' --advisory-bot-logins 'coderabbitai[bot],chatgpt-codex-connector[bot]' records these dispositions; then re-run pre-merge-readiness (drop --apply for a dry run)";

function hintComment(
  id: number,
  login: string,
  body: string,
  createdAt: string,
) {
  return {
    id: String(id),
    author: { login },
    body,
    createdAt,
    updatedAt: createdAt,
    lastEditedAt: null,
  };
}

function hintEvidence(
  comments: ReturnType<typeof hintComment>[],
  threads: Parameters<
    typeof summarizeDispositionEvidenceForGate
  >[0]['threads'] = [],
) {
  return summarizeDispositionEvidenceForGate(
    { comments, threads },
    {
      iddAgentLogins: [HINT_VIEWER],
      advisoryBotLogins: [HINT_CODERABBIT, HINT_CODEX],
      trustedMarkerLogins: [HINT_VIEWER],
      prHeadSha: HINT_HEAD,
      prAuthorLogin: HINT_VIEWER,
    },
  );
}

function hintFor(
  comments: ReturnType<typeof hintComment>[],
  evidence: ReturnType<typeof hintEvidence>,
  overrides: Partial<Parameters<typeof dispositionNoticeCommandHint>[0]> = {},
): string | null {
  return dispositionNoticeCommandHint({
    dispositionEvidence: evidence,
    comments,
    prHeadSha: HINT_HEAD,
    prNumber: 4153,
    owner: 'kurone-kito',
    repo: 'idd-skill',
    claimIssueNumber: 4163,
    claimId: HINT_CLAIM_ID,
    trustedMarkerLogins: [HINT_VIEWER],
    advisoryBotLogins: [HINT_CODERABBIT, HINT_CODEX],
    iddAgentLogins: [HINT_VIEWER],
    ...overrides,
  });
}

test('the disposition hint names the E6 helper run when only bot summaries are missing (#4163)', () => {
  const comments = [
    hintComment(
      101,
      HINT_CODERABBIT,
      HINT_CODERABBIT_SUMMARY,
      '2026-10-13T10:00:00Z',
    ),
    hintComment(102, HINT_CODEX, HINT_CODEX_COMPLETED, '2026-10-13T10:05:00Z'),
  ];
  const evidence = hintEvidence(comments);
  assert.equal(evidence.route, 'return-to-e1');
  assert.equal(evidence.blockingCount, 2);
  assert.deepEqual(
    evidence.missingRegularComments.map((entry) => entry.id),
    ['101', '102'],
  );

  const before = JSON.stringify(evidence);
  const hint = hintFor(comments, evidence);
  assert.equal(hint, HINT_EXPECTED);
  // The hint is derived from the evidence and never changes it.
  assert.equal(JSON.stringify(evidence), before);

  // The hinted output validates against the readiness schema, and the verdict
  // fields the gate reports are the same with the hint attached.
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(fixture.input, {
        ...fixture.options,
        includeDispositionEvidence: true,
      }),
    ),
  );
  summary.dispositionEvidence = JSON.parse(
    JSON.stringify({ ...evidence, hint }),
  );
  assert.deepEqual(validate(summary, readinessSchema), []);
  assert.equal(summary.dispositionEvidence.route, evidence.route);
  assert.equal(summary.dispositionEvidence.reason, evidence.reason);
  assert.equal(
    summary.dispositionEvidence.blockingCount,
    evidence.blockingCount,
  );

  // The hint is a string, and an unknown key on the object still fails.
  const badType = JSON.parse(JSON.stringify(summary));
  badType.dispositionEvidence.hint = 42;
  assert.ok(validate(badType, readinessSchema).length > 0);
  const unknownKey = JSON.parse(JSON.stringify(summary));
  unknownKey.dispositionEvidence.nextStep = 'run the helper';
  assert.ok(validate(unknownKey, readinessSchema).length > 0);
});

test('the disposition hint is absent when a human comment is also missing (#4163)', () => {
  const comments = [
    hintComment(
      101,
      HINT_CODERABBIT,
      HINT_CODERABBIT_SUMMARY,
      '2026-10-13T10:00:00Z',
    ),
    hintComment(102, HINT_CODEX, HINT_CODEX_COMPLETED, '2026-10-13T10:05:00Z'),
    hintComment(
      103,
      'reviewer-a',
      'please fix the typo in the readme',
      '2026-10-13T10:10:00Z',
    ),
  ];
  const evidence = hintEvidence(comments);
  assert.equal(evidence.missingRegularComments.length, 3);
  assert.equal(hintFor(comments, evidence), null);
});

test('the disposition hint is absent when an unresolved thread is also missing (#4163)', () => {
  const comments = [
    hintComment(
      101,
      HINT_CODERABBIT,
      HINT_CODERABBIT_SUMMARY,
      '2026-10-13T10:00:00Z',
    ),
    hintComment(102, HINT_CODEX, HINT_CODEX_COMPLETED, '2026-10-13T10:05:00Z'),
  ];
  const evidence = hintEvidence(comments, [
    {
      id: 'thread-1',
      isResolved: false,
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            author: { login: 'reviewer-a' },
            createdAt: '2026-10-13T10:12:00Z',
            body: 'need change',
          },
        ],
      },
    },
  ]);
  assert.equal(evidence.missingThreads.length, 1);
  assert.equal(evidence.missingRegularComments.length, 2);
  assert.equal(hintFor(comments, evidence), null);
});

test('the disposition hint is absent when the planner skips a summary the gate still lists (#4163)', () => {
  const running = [
    hintComment(
      101,
      HINT_CODERABBIT,
      HINT_CODERABBIT_SUMMARY,
      '2026-10-13T10:00:00Z',
    ),
    hintComment(102, HINT_CODEX, HINT_CODEX_RUNNING, '2026-10-13T10:05:00Z'),
  ];
  const runningEvidence = hintEvidence(running);
  assert.deepEqual(
    runningEvidence.missingRegularComments.map((entry) => entry.id),
    ['101', '102'],
  );
  assert.equal(hintFor(running, runningEvidence), null);

  const inProgress = [
    hintComment(
      201,
      HINT_CODERABBIT,
      '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n' +
        `${CODERABBIT_REVIEW_IN_PROGRESS_MARKER}\n\n` +
        '> [!NOTE]\n' +
        '> Currently processing new changes in this PR. This may take a few minutes, please wait...\n\n' +
        '<!-- end of auto-generated comment: review in progress by coderabbit.ai -->',
      '2026-10-13T11:00:00Z',
    ),
    hintComment(202, HINT_CODEX, HINT_CODEX_COMPLETED, '2026-10-13T11:05:00Z'),
  ];
  const inProgressEvidence = hintEvidence(inProgress);
  assert.ok(
    inProgressEvidence.missingRegularComments.some(
      (entry) => entry.id === '201',
    ),
  );
  assert.equal(hintFor(inProgress, inProgressEvidence), null);
});

test('the disposition hint covers a rate-limit notice alongside a completed Codex summary (#4163)', () => {
  const comments = [
    hintComment(
      201,
      HINT_CODERABBIT,
      HINT_CODERABBIT_NOTICE,
      '2026-10-13T11:00:00Z',
    ),
    hintComment(202, HINT_CODEX, HINT_CODEX_COMPLETED, '2026-10-13T11:05:00Z'),
  ];
  const evidence = hintEvidence(comments);
  assert.equal(hintFor(comments, evidence), HINT_EXPECTED);
});

test('the disposition hint needs every command input and a trusted IDD-agent login (#4163)', () => {
  const comments = [
    hintComment(
      101,
      HINT_CODERABBIT,
      HINT_CODERABBIT_SUMMARY,
      '2026-10-13T10:00:00Z',
    ),
    hintComment(102, HINT_CODEX, HINT_CODEX_COMPLETED, '2026-10-13T10:05:00Z'),
  ];
  const evidence = hintEvidence(comments);
  assert.equal(typeof hintFor(comments, evidence), 'string');
  assert.equal(hintFor(comments, evidence, { prNumber: null }), null);
  assert.equal(hintFor(comments, evidence, { owner: '' }), null);
  assert.equal(hintFor(comments, evidence, { claimIssueNumber: null }), null);
  assert.equal(hintFor(comments, evidence, { claimId: 'not a token' }), null);
  assert.equal(hintFor(comments, evidence, { trustedMarkerLogins: [] }), null);
  assert.equal(
    hintFor(comments, evidence, { advisoryBotLogins: ['bad login!'] }),
    null,
  );
  // An unset advisory list names the helper's default pair, so the hint is the
  // same string as with that pair given explicitly.
  assert.equal(
    hintFor(comments, evidence, { advisoryBotLogins: [] }),
    HINT_EXPECTED,
  );
  // An IDD-agent login the helper would not credit as trusted: no hint.
  assert.equal(
    hintFor(comments, evidence, { iddAgentLogins: [HINT_VIEWER, 'idd-bot'] }),
    null,
  );
});

// #4163: the collector wiring. The hint is attached inside
// collectPreMergeReadiness, so these run the real collector against the fake
// provider rather than the pure helper alone.
function hintCollectorPort(comments: ProviderComment[]): ProviderPort {
  return createFakeProviderAdapter({
    viewerLogin: HINT_VIEWER,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: HINT_HEAD,
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [{ number: 7 }],
      },
    },
    comments: { 1: comments },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-10-13T10:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
  });
}

// #6111: the same fake PR as hintCollectorPort, but with no closing reference,
// the only shape --claimless accepts without a valid out-of-loop marker.
function hintClaimlessCollectorPort(comments: ProviderComment[]): ProviderPort {
  return createFakeProviderAdapter({
    viewerLogin: HINT_VIEWER,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: HINT_HEAD,
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [],
      },
    },
    comments: { 1: comments },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-10-13T10:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
  });
}

function hintCollectorComment(
  id: number,
  authorLogin: string,
  body: string,
  createdAt: string,
): ProviderComment {
  return {
    id,
    body,
    createdAt,
    updatedAt: createdAt,
    authorLogin,
    lastEditedAt: null,
  };
}

// The collector also reads its trusted and advisory lists from the environment,
// so the collector hint test clears those values while it runs.
function withHintEnvCleared<T>(run: () => T): T {
  const names = [
    'IDD_ADVISORY_BOT_LOGINS',
    'IDD_TRUSTED_MARKER_ACTORS',
  ] as const;
  const saved = names.map((name) => process.env[name]);
  for (const name of names) {
    delete process.env[name];
  }
  try {
    return run();
  } finally {
    names.forEach((name, index) => {
      const value = saved[index];
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    });
  }
}

test('collectPreMergeReadiness attaches the disposition hint only when the blocker is bot summaries alone (#4163)', () => {
  const collect = (comments: ProviderComment[]) =>
    withHintEnvCleared(() =>
      collectPreMergeReadiness(
        [
          '--pr',
          '1',
          '--claim-issue',
          '7',
          '--claim-id',
          HINT_CLAIM_ID,
          '--owner',
          'o',
          '--repo',
          'r',
          '--now',
          '2026-10-13T11:00:00Z',
        ],
        () => hintCollectorPort(comments),
        () => ({}),
      ),
    );
  const summaries = [
    hintCollectorComment(
      101,
      HINT_CODERABBIT,
      HINT_CODERABBIT_SUMMARY,
      '2026-10-13T10:00:00Z',
    ),
    hintCollectorComment(
      102,
      HINT_CODEX,
      HINT_CODEX_COMPLETED,
      '2026-10-13T10:05:00Z',
    ),
  ];

  const eligible = collect(summaries);
  const evidence = eligible.dispositionEvidence;
  assert.ok(evidence);
  assert.equal(evidence.route, 'return-to-e1');
  assert.equal(evidence.reason, 'missing-disposition-evidence');
  assert.equal(evidence.blockingCount, 2);
  assert.deepEqual(
    evidence.missingRegularComments.map((entry) => entry.id),
    ['101', '102'],
  );
  // The trusted list is the viewer, and the advisory list is the default pair.
  assert.equal(
    evidence.hint,
    "E6 PATH B helper-first: node scripts/disposition-non-review-notices.mjs --pr 1 --apply --owner o --repo r --claim-issue 7 --claim-id 555cc2e9-9f25-45bb-ba7d-736e5e0d85bd --trusted-marker-logins 'kurone-kito' --advisory-bot-logins 'coderabbitai[bot],chatgpt-codex-connector[bot]' records these dispositions; then re-run pre-merge-readiness (drop --apply for a dry run)",
  );
  assert.deepEqual(validate(eligible, readinessSchema), []);

  // A human comment joins the blocking set: the same verdict, and no hint.
  const mixed = collect([
    ...summaries,
    hintCollectorComment(
      103,
      'reviewer-a',
      'please fix the typo in the readme',
      '2026-10-13T10:10:00Z',
    ),
  ]);
  assert.equal(mixed.dispositionEvidence?.route, 'return-to-e1');
  assert.equal(mixed.dispositionEvidence?.blockingCount, 3);
  assert.equal(mixed.dispositionEvidence?.hint, undefined);
  assert.deepEqual(validate(mixed, readinessSchema), []);
});

test('pre-merge readiness always carries waiverEvidence and the schema requires it', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: false,
  });

  // The summary literal always attaches waiverEvidence (unlike the gated
  // dispositionEvidence), so a normal output carries it and validates.
  assert.ok(
    Object.hasOwn(summary, 'waiverEvidence'),
    'waiverEvidence is always present',
  );
  assert.equal(Object.hasOwn(summary, 'dispositionEvidence'), false);
  assert.deepEqual(validate(summary, readinessSchema), []);

  // Dropping the always-present envelope must fail validation now that the
  // schema lists waiverEvidence in its root `required`.
  const withoutWaiver = JSON.parse(JSON.stringify(summary));
  delete withoutWaiver.waiverEvidence;
  assert.ok(validate(withoutWaiver, readinessSchema).length > 0);

  // dispositionEvidence stays optional: an output that never emits it still
  // validates (the clean summary above), and dropping it from an output that
  // did emit it also validates.
  const withDisposition = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });
  assert.ok(
    Object.hasOwn(withDisposition, 'dispositionEvidence'),
    'includeDispositionEvidence should emit dispositionEvidence',
  );
  const withoutDisposition = JSON.parse(JSON.stringify(withDisposition));
  delete withoutDisposition.dispositionEvidence;
  assert.deepEqual(validate(withoutDisposition, readinessSchema), []);
});

test('#2323: localValidationEvidence is informational only and never clears a required-check blocker', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/ci-not-ready.json');

  // A caller-supplied resolution reporting valid, present local evidence
  // covering the exact required check the fixture's own CI gate is missing
  // ("test") -- if this field could ever influence the merge gate, this is
  // the shape that would prove it.
  const localValidationEvidenceSummary = {
    present: true,
    reason: '',
    evidence: {
      actor: 'kurone-kito',
      headSha: fixture.input.prHeadSha,
      commandSet: 'pre-push-validate',
      covers: ['lint', 'test'],
      outcome: 'pass',
      createdAt: '2026-05-11T23:59:00Z',
    },
  };

  const baseline = buildPreMergeReadinessSummary(
    fixture.input,
    fixture.options,
  );
  const withEvidence = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    localValidationEvidenceSummary,
  });

  // Additive only: every other field is byte-for-byte identical.
  const withEvidenceMinusField = { ...withEvidence };
  delete (withEvidenceMinusField as { localValidationEvidence?: unknown })
    .localValidationEvidence;
  assert.deepEqual(withEvidenceMinusField, baseline);

  // The field itself carries exactly what was passed in.
  assert.deepEqual(
    (withEvidence as { localValidationEvidence?: unknown })
      .localValidationEvidence,
    localValidationEvidenceSummary,
  );

  // The required-check blocker for the still-missing "test" check survives
  // unchanged, and `ready` stays false: local evidence never derives a
  // merge.
  assert.equal(withEvidence.ready, false);
  assert.deepEqual(withEvidence.blockers, baseline.blockers);
  const withEvidenceBlockers = withEvidence.blockers as {
    gate: string;
    detail: string;
  }[];
  assert.ok(
    withEvidenceBlockers.some((blocker) => blocker.gate === 'ci'),
    'the ci blocker for the missing required check must survive',
  );
  const withEvidenceCi = withEvidence.ci as {
    requiredChecksPassing: boolean;
    missingRequiredCheckNames: string[];
  };
  assert.equal(withEvidenceCi.requiredChecksPassing, false);
  assert.deepEqual(withEvidenceCi.missingRequiredCheckNames, ['test']);

  // Baseline (no evidence supplied) never carries the field at all.
  assert.equal(Object.hasOwn(baseline, 'localValidationEvidence'), false);

  assert.deepEqual(validate(withEvidence, readinessSchema), []);
});

test('pre-merge readiness exposes effective advisory policy', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    requestCap: 12,
    pendingWindowMinutes: 45,
    settledWindowMinutes: 15,
    pollIntervalMinutes: 3,
    capExhaustedRoute: 'hold',
  });

  const advisoryWait = summary.advisoryWait as Record<string, unknown>;
  assert.equal(advisoryWait.requestCap, 12);
  assert.equal(advisoryWait.pendingWindowMinutes, 45);
  assert.equal(advisoryWait.settledWindowMinutes, 15);
  assert.equal(advisoryWait.pollIntervalMinutes, 3);
  assert.equal(advisoryWait.capExhaustedRoute, 'hold');
  assert.deepEqual(validate(summary, readinessSchema), []);
});

test('required check summaries block when no merge-gate policy evidence exists', () => {
  assert.deepEqual(summarizeRequiredChecks([], [], {}), {
    status: 'unknown',
    noRequiredChecksConfigured: true,
    protectionReadsUnreadable: false,
    presentRunConclusion: 'none',
    requiredCheckCount: 0,
    generatedRequiredCheckCount: 0,
    requiredChecksGenerated: false,
    requiredChecksPassing: false,
    requiredCheckNames: [],
    missingRequiredCheckNames: [],
    discardedNonPassingRequiredChecks: [],
    sourcePinnedRequiredCheckNames: [],
    sourcePinnedUnresolved: false,
    identityUnresolvedRequiredCheckNames: [],
    nonTargetEventRequiredCheckNames: [],
    preDowngradeStatus: 'unknown',
    checks: [],
  });
});

test('classic branch protection check metadata keeps source-pinned checks conservative', () => {
  const summary = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS', completedAt: '2026-05-12T00:32:10Z' }],
    [],
    { required_status_checks: { checks: [{ context: 'lint', app_id: 1 }] } },
  );

  assert.equal(summary.status, 'unknown');
  assert.deepEqual(summary.requiredCheckNames, ['lint']);
  // #1689: names the specific source-pinned check(s) so a blocker detail can
  // cite the real cause instead of a generic CI message.
  assert.deepEqual(summary.sourcePinnedRequiredCheckNames, ['lint']);
});

test('classic branch protection app_id -1 does not force source-pinned status', () => {
  const summary = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS', completedAt: '2026-05-12T00:32:10Z' }],
    [],
    { required_status_checks: { checks: [{ context: 'lint', app_id: -1 }] } },
  );

  assert.equal(summary.status, 'success');
  assert.deepEqual(summary.requiredCheckNames, ['lint']);
  assert.deepEqual(summary.sourcePinnedRequiredCheckNames, []);
});

// #1689: the `ciGate.trustSourcePinnedRequiredChecks` opt-in lets a
// repository operator who has verified out-of-band that the pinned
// integration is the sole producer of a named required check treat its
// green state as trusted, instead of being permanently stuck at `unknown`
// with no passing path at all (the bug this option fixes).
test('trustSourcePinnedRequiredChecks opts a source-pinned but present-and-passing required check into success', () => {
  const summary = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS', completedAt: '2026-05-12T00:32:10Z' }],
    [],
    { required_status_checks: { checks: [{ context: 'lint', app_id: 1 }] } },
    { trustSourcePinnedRequiredChecks: true },
  );

  assert.equal(summary.status, 'success');
  assert.equal(summary.requiredChecksPassing, true);
  assert.deepEqual(summary.sourcePinnedRequiredCheckNames, []);
});

// The knob must not relax the fully-unnamed pinned case (a ruleset
// `workflows` rule with no enumerable check name): there is no check name
// to correlate with a live run at all, so `noRequiredChecksConfigured`
// stays false regardless of the opt-in.
test('trustSourcePinnedRequiredChecks does not relax an unnamed workflows-rule pin', () => {
  const summary = summarizeRequiredChecks(
    [],
    [{ type: 'workflows', parameters: {} }],
    {},
    { trustSourcePinnedRequiredChecks: true },
  );

  assert.equal(summary.noRequiredChecksConfigured, false);
});

test('required workflow rules keep CI conservative even when named checks pass', () => {
  const summary = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS', completedAt: '2026-05-12T00:32:10Z' }],
    [
      {
        type: 'workflows',
        parameters: {
          workflows: [{ repository_id: 1, path: '.github/workflows/ci.yml' }],
        },
      },
    ],
    { required_status_checks: { contexts: ['lint'] } },
  );

  assert.equal(summary.status, 'unknown');
  assert.equal(summary.requiredChecksPassing, false);
  // #1689: the `lint` context itself is not individually pinned (only the
  // sibling `workflows` rule is), so it never lands in
  // sourcePinnedRequiredCheckNames -- but the downgrade must still be
  // attributable via sourcePinnedUnresolved, so a blocker detail can name
  // the cause instead of falling through to the generic CI message.
  assert.deepEqual(summary.sourcePinnedRequiredCheckNames, []);
  assert.equal(summary.sourcePinnedUnresolved, true);
});

// #1689: the opt-in must not relax this mixed case even though the named
// `lint` check would itself qualify -- the sibling `workflows` rule has no
// check name to correlate with a live run at all, so it stays fail-closed
// regardless of trustSourcePinnedRequiredChecks.
test('trustSourcePinnedRequiredChecks does not relax a mixed named-check-plus-workflows-rule pin', () => {
  const summary = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS', completedAt: '2026-05-12T00:32:10Z' }],
    [
      {
        type: 'workflows',
        parameters: {
          workflows: [{ repository_id: 1, path: '.github/workflows/ci.yml' }],
        },
      },
    ],
    { required_status_checks: { contexts: ['lint'] } },
    { trustSourcePinnedRequiredChecks: true },
  );

  assert.equal(summary.status, 'unknown');
  assert.equal(summary.requiredChecksPassing, false);
  assert.equal(summary.sourcePinnedUnresolved, true);
});

test('CODEOWNERS patterns with slashes stay root anchored', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('docs/* @org/docs\n', [
      'docs/file.md',
      'src/docs/file.md',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 2,
      unmatchedFiles: ['src/docs/file.md'],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/docs'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS **/ patterns match both root and nested files', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('**/README.md @org/docs\n', [
      'README.md',
      'docs/README.md',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 2,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/docs'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS middle **/ segments match zero or more directories', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('docs/**/README.md @org/docs\n', [
      'docs/README.md',
      'docs/guides/README.md',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 2,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/docs'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS trailing slash patterns match directories at any depth', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('apps/ @org/apps\n', [
      'apps/main.ts',
      'src/apps/main.ts',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 2,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/apps'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS directory-style patterns match descendants', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('**/logs @org/ops\n', ['build/logs/app.log']),
    {
      ruleCount: 1,
      changedFileCount: 1,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/ops'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS dot-prefixed directory patterns match descendants', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('.github @org/automation\n', [
      '.github/workflows/ci.yml',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 1,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/automation'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS dotted literal patterns match descendant paths', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('proto.v1 @org/api\n', [
      'proto.v1/service.proto',
      'src/proto.v1/service.proto',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 2,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/api'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS patterns preserve escaped spaces', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('docs/My\\ File.md @org/docs\n', [
      'docs/My File.md',
    ]),
    {
      ruleCount: 1,
      changedFileCount: 1,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: ['org/docs'],
      codeownerEmailAddresses: [],
    },
  );
});

test('CODEOWNERS ownerless overrides clear inherited ownership', () => {
  assert.deepEqual(
    resolveCodeownersForFiles('/apps/ @org/apps\n/apps/github\n', [
      'apps/github/routes.ts',
    ]),
    {
      ruleCount: 2,
      changedFileCount: 1,
      unmatchedFiles: [],
      codeownerUserLogins: [],
      codeownerTeamSlugs: [],
      codeownerEmailAddresses: [],
    },
  );
});

test('higher-priority empty CODEOWNERS files stop fallback to lower-priority locations', () => {
  assert.equal(
    selectCodeownersText([
      {},
      { content: '' },
      { content: Buffer.from('*.js @org/root\n').toString('base64') },
    ]),
    '',
  );
});

test('required reviewer rule objects stay blocking until GitHub marks approval satisfied', () => {
  const branchRules = [
    {
      type: 'pull_request',
      parameters: {
        required_reviewers: [
          {
            reviewer: { type: 'Team', id: 42 },
            minimum_approvals: 1,
          },
        ],
      },
    },
  ];

  const pending = summarizeReviewerStates([], {
    branchRules,
    reviewDecision: '',
  });
  assert.equal(pending.requiredApprovalsSatisfied, false);
  assert.deepEqual(pending.requiredReviewerTeams, ['team/42']);

  const approved = summarizeReviewerStates([], {
    branchRules,
    reviewDecision: 'APPROVED',
  });
  assert.equal(approved.requiredApprovalsSatisfied, true);
});

test('required reviewer file patterns only apply when changed files match', () => {
  const branchRules = [
    {
      type: 'pull_request',
      parameters: {
        required_reviewers: [
          {
            reviewer: { type: 'Team', id: 42 },
            minimum_approvals: 1,
            file_patterns: ['docs/**'],
          },
        ],
      },
    },
  ];

  const nonMatching = summarizeReviewerStates([], {
    branchRules,
    changedFiles: ['src/index.js'],
    reviewDecision: '',
  });
  assert.equal(nonMatching.requiredApprovalsSatisfied, true);

  const matching = summarizeReviewerStates([], {
    branchRules,
    changedFiles: ['docs/idd-workflow.md'],
    reviewDecision: '',
  });
  assert.equal(matching.requiredApprovalsSatisfied, false);
});

test('reviewDecision blocks approval-count fallback when GitHub still requires review', () => {
  const summary = summarizeReviewerStates(
    [
      {
        author: { login: 'reviewer' },
        state: 'APPROVED',
        submittedAt: '2026-05-12T00:25:11Z',
      },
    ],
    {
      branchRules: [
        {
          type: 'pull_request',
          parameters: { required_approving_review_count: 1 },
        },
      ],
      reviewDecision: 'REVIEW_REQUIRED',
    },
  );

  assert.equal(summary.requiredApprovalsSatisfied, false);
});

test('advisory bots do not block CHANGES_REQUESTED even when configured in policy', () => {
  const summary = summarizeReviewerStates(
    [
      {
        author: { login: 'copilot-pull-request-reviewer' },
        state: 'CHANGES_REQUESTED',
        submittedAt: '2026-05-12T00:25:11Z',
      },
    ],
    {
      advisoryBotLogins: ['copilot-pull-request-reviewer'],
      branchRules: [
        {
          type: 'pull_request',
          parameters: {
            required_reviewers: [
              { login: 'copilot-pull-request-reviewer', minimum_approvals: 1 },
            ],
            require_code_owner_review: true,
          },
        },
      ],
      codeownersText: '* @copilot-pull-request-reviewer',
      changedFiles: ['docs/idd-workflow.md'],
    },
  );

  assert.equal(summary.humanChangesRequestedCount, 0);
  assert.deepEqual(summary.blockingChangesRequestedLogins, []);
});

// #1818: buildPreMergeReadinessSummary threads options.primaryBotLogin to
// buildAdvisoryWaitSummary, but the summarizeReviewerStates(reviews, {...})
// call inside that same function only forwarded advisoryBotLogins -- a
// configured custom primaryBotLogin (not one of isKnownReviewBot's hardcoded
// Copilot forms, and not separately added to advisoryBotLogins) was silently
// counted as a human approval. Exercised end to end through
// buildPreMergeReadinessSummary, passing primaryBotLogin as its own option
// the way a real caller would -- not by adding the custom login to
// advisoryBotLogins in the test setup, which would validate the classifier
// without proving the wiring gap is closed.
test('buildPreMergeReadinessSummary: primaryBotLogin is excluded from human approval and codeowner-approval counting', () => {
  const prHeadSha = '4444444444444444444444444444444444444444';
  const customBotLogin = 'my-custom-review-bot[bot]';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [
        {
          author: { login: customBotLogin },
          state: 'APPROVED',
          commitId: prHeadSha,
          submittedAt: '2026-08-02T00:00:00Z',
        },
      ],
      changedFiles: ['README.md'],
      codeownersText: `* @${customBotLogin}\n`,
      branchRules: [
        {
          type: 'pull_request',
          parameters: { require_code_owner_review: true },
        },
      ],
      // Deliberately not 'APPROVED', so codeownerApprovalSatisfied cannot be
      // trivially satisfied by reviewDecision alone -- it must come from
      // codeownerApproved, the field this fix protects.
      reviewDecision: 'REVIEW_REQUIRED',
    },
    {
      now: '2026-08-02T00:05:00Z',
      // The custom login is intentionally absent here -- proving the fix
      // works via primaryBotLogin alone.
      advisoryBotLogins: [],
      primaryBotLogin: customBotLogin,
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.equal(reviewerStates.humanApprovedCount, 0);
  assert.equal(reviewerStates.codeownerApprovalSatisfied, false);
});

// #2251 (Copilot review follow-up on PR #2387): detectMalformedReviewWatermarkComments
// has its own unit coverage in review-gate.test.mts, but nothing previously
// exercised buildPreMergeReadinessSummary's end-to-end wiring of it into
// reviewCurrency.comparisonReason -- a future refactor could silently break
// that wiring without a red test. This proves a review-watermark-shaped
// comment whose note is glued directly to the leading underscore (`_IDD ...`,
// no space, missing OPTIONAL_IDD_VISIBLE_NOTE_PATTERN's `\bIDD\b` boundary)
// surfaces as 'malformed-watermark', not the generic 'missing-watermark'.
test('buildPreMergeReadinessSummary: a malformed review-watermark comment surfaces a distinct comparisonReason', () => {
  const prHeadSha = '7777777777777777777777777777777777777777';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: [
            `<!-- review-watermark: claude-x claim-1 ${prHeadSha} none 0 none -->`,
            '_IDD note glued directly to the leading underscore, no space before it_',
          ].join('\n'),
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'malformed-watermark');
});

// #3339: a review-watermark-shaped comment whose head SHA is 12 hex
// characters (not the required 40) is accepted by the loose shape
// `pattern` but rejected by parseReviewWatermarkComment's stricter field
// check -- proving the same 'malformed-watermark' (not 'missing-watermark')
// wiring as the glued-note case above also covers this distinct,
// field-level defect class end to end.
test('buildPreMergeReadinessSummary: a review-watermark comment with a too-short head SHA surfaces malformed-watermark', () => {
  const prHeadSha = '7777777777777777777777777777777777777777';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `<!-- review-watermark: claude-x claim-1 ${'a'.repeat(
            12,
          )} none 0 none -->`,
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'malformed-watermark');
});

// Same field-level defect class, this time on the `maxActivityUpdatedAt`
// field: neither a valid ISO-8601 timestamp nor the literal `none`
// sentinel.
test('buildPreMergeReadinessSummary: a review-watermark comment with an invalid maxActivityUpdatedAt surfaces malformed-watermark', () => {
  const prHeadSha = '8888888888888888888888888888888888888888';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `<!-- review-watermark: claude-x claim-1 ${prHeadSha} not-a-timestamp 0 none -->`,
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'malformed-watermark');
});

// Control case for the two tests above: with no watermark-shaped comment
// at all (malformed or otherwise), the generic 'missing-watermark' reason
// must still apply -- proving the new field-invalid branch does not widen
// detectMalformedReviewWatermarkComments into flagging ordinary absence.
test('buildPreMergeReadinessSummary: no watermark-shaped comment at all stays missing-watermark', () => {
  const prHeadSha = '9999999999999999999999999999999999999999';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: 'just an ordinary regular comment, not marker-shaped at all',
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'missing-watermark');
});

// #3950: a missing watermark names its next step in `hint`, and the
// readiness summary (and its schema) carries that hint. `detail` keeps its
// existing text so consumers that match it still work.
test('buildPreMergeReadinessSummary: missing-watermark review-currency blocker carries the E1 hint', () => {
  const prHeadSha = '9999999999999999999999999999999999999999';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: 'just an ordinary regular comment, not marker-shaped at all',
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const blockers = summary.blockers as Array<Record<string, unknown>>;
  const blocker = blockers.find((b) => b.gate === 'review-currency');
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.equal(
    blocker.detail,
    'comparisonRoute is "return-to-e1" (expected "proceed"): missing-watermark',
  );
  const hint = String(blocker.hint);
  for (const token of [
    'E1',
    'Step 1',
    'Step 2',
    '--type watermark',
    '--expected-head-sha',
    '--agent-id',
    '--claim-id',
    '--apply',
    '--operation-local',
    '--prior-head-sha',
    'profile-selected',
  ]) {
    assert.ok(hint.includes(token), `hint should name ${token}`);
  }
  // The blocker item must accept `hint` on its own, too.
  const blockerItemSchema = (
    readinessSchema as { properties: { blockers: { items: unknown } } }
  ).properties.blockers.items;
  assert.deepEqual(validate(blocker, blockerItemSchema), []);
});

// #3950: the full summary, not just the blocker item, must validate when the
// watermark is missing. The clean fixture is schema-valid and carries one
// watermark; dropping that comment leaves a missing-watermark summary built
// from the same valid input.
test('buildPreMergeReadinessSummary: a missing-watermark summary built from the clean fixture validates against the full schema', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const comments = (fixture.input.comments as Array<{ body?: string }>).filter(
    (comment) =>
      !String(comment.body ?? '').startsWith('<!-- review-watermark:'),
  );
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, comments },
    fixture.options,
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonReason, 'missing-watermark');
  const blockers = summary.blockers as Array<Record<string, unknown>>;
  const blocker = blockers.find((b) => b.gate === 'review-currency');
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.equal(typeof blocker.hint, 'string');
  assert.deepEqual(validate(summary, readinessSchema), []);
});

// #4124: a same-timestamp-count-growth review-currency blocker names the next
// step in `hint`. The literal is compared verbatim, and `gate`, `detail`, and
// the review-currency fields keep the values the comparison produced.
const SAME_TIMESTAMP_COUNT_GROWTH_HINT_TEXT =
  'More review items exist now than the last review watermark counted, with no newer non-ack-only activity. Take a fresh snapshot (E1 Step 1), record a fresh watermark for the current head (E1 Step 2), continue through E1 Step 3, the E2 critique pass, and E3 (follow its route), then re-run readiness.';

test('computePreMergeReadinessBlockers: same-timestamp-count-growth review-currency blocker carries the next-step hint (#4124)', () => {
  const report = {
    prHeadSha: '9999999999999999999999999999999999999999',
    reviewCurrency: {
      comparisonRoute: 'return-to-e1',
      comparisonReason: 'same-timestamp-count-growth',
    },
    threads: { actionableCount: 0 },
    advisoryWait: { f3Outcome: 'SATISFIED' },
    ci: {
      status: 'success',
      requiredChecksPassing: true,
      noRequiredChecksConfigured: false,
      presentRunConclusion: 'none',
      discardedNonPassingRequiredChecks: [],
    },
    reviewerStates: {
      requiredApprovalsSatisfied: true,
      codeownerApprovalSatisfied: true,
      codeownerSelfApproval: { status: 'not_applicable' },
    },
    claim: { matchesExpectedClaim: true, reason: 'match' },
    dispositionEvidence: { route: 'proceed', blockingCount: 0 },
    branchCurrency: {
      mergeStateStatus: 'CLEAN',
      mergeable: 'MERGEABLE',
      requiresUpToDateHead: false,
      requiresUpToDateHeadSource: 'none',
    },
  };
  const reviewCurrencyBefore = structuredClone(report.reviewCurrency);
  const blocker = computePreMergeReadinessBlockers(report).find(
    (b) => b.gate === 'review-currency',
  );
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.equal(blocker.gate, 'review-currency');
  assert.equal(
    blocker.detail,
    'comparisonRoute is "return-to-e1" (expected "proceed"): same-timestamp-count-growth',
  );
  assert.equal(blocker.hint, SAME_TIMESTAMP_COUNT_GROWTH_HINT_TEXT);
  assert.deepEqual(report.reviewCurrency, reviewCurrencyBefore);
  // The blocker item must accept `hint` on its own, too.
  const blockerItemSchema = (
    readinessSchema as { properties: { blockers: { items: unknown } } }
  ).properties.blockers.items;
  assert.deepEqual(validate(blocker, blockerItemSchema), []);
});

// #4124: a watermark whose total-item-count is below the live count, with no
// newer activity, yields same-timestamp-count-growth and the same next step.
// Only the copy used here is lowered; the fixture file itself is not edited.
test('buildPreMergeReadinessSummary: a lowered watermark count gives the same-timestamp-count-growth hint (#4124)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const watermarkFields = '2026-05-11T23:56:00Z 3 2026-05-11T23:57:00Z';
  const comments = (fixture.input.comments as Array<{ body?: string }>).map(
    (comment) => {
      const body = String(comment.body ?? '');
      if (!body.startsWith('<!-- review-watermark:')) {
        return comment;
      }
      assert.ok(
        body.includes(watermarkFields),
        'expected the fixture watermark fields',
      );
      return {
        ...comment,
        body: body.replace(
          watermarkFields,
          '2026-05-11T23:56:00Z 2 2026-05-11T23:57:00Z',
        ),
      };
    },
  );
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, comments },
    fixture.options,
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'same-timestamp-count-growth');
  const blockers = summary.blockers as Array<Record<string, unknown>>;
  const blocker = blockers.find((b) => b.gate === 'review-currency');
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.equal(blocker.hint, SAME_TIMESTAMP_COUNT_GROWTH_HINT_TEXT);
  assert.deepEqual(validate(summary, readinessSchema), []);
});

// #4098: a disposition-evidence blocker computed with no review watermark
// names the fresh-watermark step, and a summary with a watermark (or with no
// computed disposition results) carries no hint on that blocker at all.
const NO_WATERMARK_DISPOSITION_TEXT =
  'No review watermark exists for this claim yet, so these results are ' +
  'computed without a snapshot boundary. Take a fresh snapshot (E1 Step 1), ' +
  'record a watermark for the current head (E1 Step 2), then re-run ' +
  'readiness before any hold decision.';
const NEWER_ACTIVITY_TEXT =
  'Activity landed after the last review watermark, including your own ' +
  'comments. Record a fresh watermark for the current head, then re-run ' +
  'readiness.';

function resolvedReviewerThread4098(createdAt: string) {
  return {
    id: 'thread-4098-resolved',
    isResolved: true,
    updatedAt: '',
    reviewerReopenedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          body: 'Consider renaming this helper.',
          createdAt,
          updatedAt: createdAt,
          lastEditedAt: null,
        },
      ],
    },
  };
}

function blockerNamed(summary: unknown, gate: string) {
  const blockers = (summary as Record<string, unknown>).blockers as Array<
    Record<string, unknown>
  >;
  return blockers.find((b) => b.gate === gate);
}

test('pre-merge readiness: disposition-evidence with no watermark carries the fresh-watermark hint (#4098)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const comments = (fixture.input.comments as Array<{ body?: string }>).filter(
    (comment) =>
      !String(comment.body ?? '').startsWith('<!-- review-watermark:'),
  );
  const threads = [
    ...(fixture.input.threads as unknown[]),
    resolvedReviewerThread4098('2026-05-11T23:50:00Z'),
  ];
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, comments, threads },
    { ...fixture.options, includeDispositionEvidence: true },
  );

  const disposition = (summary as Record<string, unknown>)
    .dispositionEvidence as Record<string, unknown>;
  assert.equal(disposition.route, 'return-to-e1');
  assert.equal(disposition.blockingCount, 1);
  const blocker = blockerNamed(summary, 'disposition-evidence');
  assert.ok(blocker, 'expected a disposition-evidence blocker');
  assert.equal(
    blocker.detail,
    'dispositionEvidence.route is "return-to-e1" (expected "proceed"), blockingCount=1 (expected 0)',
  );
  assert.equal(blocker.hint, NO_WATERMARK_DISPOSITION_TEXT);
  assert.deepEqual(validate(summary, readinessSchema), []);
});

test('pre-merge readiness: a disposition-evidence blocker with a watermark carries no hint (#4098)', () => {
  // The clean watermark's boundary is 2026-05-11T23:56:00Z. Feedback newer
  // than that boundary keeps the resolved thread blocking, so the blocker
  // still exists and only its absent hint is under test.
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const threads = [
    ...(fixture.input.threads as unknown[]),
    resolvedReviewerThread4098('2026-05-11T23:58:00Z'),
  ];
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, threads },
    { ...fixture.options, includeDispositionEvidence: true },
  );

  const reviewCurrency = (summary as Record<string, unknown>)
    .reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.watermarkPresent, true);
  const blocker = blockerNamed(summary, 'disposition-evidence');
  assert.ok(blocker, 'expected a disposition-evidence blocker');
  assert.equal(blocker.gate, 'disposition-evidence');
  assert.equal(
    'hint' in blocker,
    false,
    'a watermark-backed disposition blocker has no hint property',
  );
});

test('pre-merge readiness: a disposition-evidence blocker without computed results carries no hint (#4098)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const comments = (fixture.input.comments as Array<{ body?: string }>).filter(
    (comment) =>
      !String(comment.body ?? '').startsWith('<!-- review-watermark:'),
  );
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, comments },
    fixture.options,
  );

  const blocker = blockerNamed(summary, 'disposition-evidence');
  assert.ok(blocker, 'expected a disposition-evidence blocker');
  assert.equal(
    'hint' in blocker,
    false,
    'disposition results that were not computed must not carry the hint',
  );
});

test('pre-merge readiness: newer-activity review-currency blocker carries the fresh-watermark hint (#4098)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const operatorComment = {
    id: 'operator-note-4098',
    author: { login: 'kurone-kito' },
    body: 'Holding this PR until the rename lands.',
    createdAt: '2026-05-11T23:59:00Z',
    updatedAt: '2026-05-11T23:59:00Z',
    lastEditedAt: null,
  };
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [...fixture.input.comments, operatorComment],
    },
    fixture.options,
  );

  const reviewCurrency = (summary as Record<string, unknown>)
    .reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'newer-activity');
  const blocker = blockerNamed(summary, 'review-currency');
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.equal(
    blocker.detail,
    'comparisonRoute is "return-to-e1" (expected "proceed"): newer-activity',
  );
  assert.equal(blocker.hint, NEWER_ACTIVITY_TEXT);
  assert.deepEqual(validate(summary, readinessSchema), []);
});

test('pre-merge readiness: missing-watermark review-currency hint keeps its exact text (#4098)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const comments = (fixture.input.comments as Array<{ body?: string }>).filter(
    (comment) =>
      !String(comment.body ?? '').startsWith('<!-- review-watermark:'),
  );
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, comments },
    fixture.options,
  );

  const blocker = blockerNamed(summary, 'review-currency');
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.equal(blocker.hint, MISSING_WATERMARK_HINT);
});

// #4097: a missing required check on a DIRTY head names the merge-conflict
// route in the `ci` blocker's `hint`. The fixture is shaped like a ready
// report, with only `ci` and `branchCurrency` varying per case.
function ciBlockerFor(mergeStateStatus: string, ciStatus: string) {
  const report = {
    prHeadSha: '9999999999999999999999999999999999999999',
    reviewCurrency: { comparisonRoute: 'proceed', comparisonReason: 'match' },
    threads: { actionableCount: 0 },
    advisoryWait: { f3Outcome: 'SATISFIED' },
    ci: {
      status: ciStatus,
      requiredChecksPassing: ciStatus === 'success',
      noRequiredChecksConfigured: false,
      presentRunConclusion: 'none',
      discardedNonPassingRequiredChecks: [],
    },
    reviewerStates: {
      requiredApprovalsSatisfied: true,
      codeownerApprovalSatisfied: true,
      codeownerSelfApproval: { status: 'not_applicable' },
    },
    claim: { matchesExpectedClaim: true, reason: 'match' },
    dispositionEvidence: { route: 'proceed', blockingCount: 0 },
    branchCurrency: {
      mergeStateStatus,
      mergeable: 'MERGEABLE',
      requiresUpToDateHead: false,
      requiresUpToDateHeadSource: 'none',
    },
  };
  return computePreMergeReadinessBlockers(report).find(
    (blocker) => blocker.gate === 'ci',
  );
}

test('computePreMergeReadinessBlockers: missing ci on a DIRTY head carries the merge-conflict hint (#4097)', () => {
  const dirty = ciBlockerFor('DIRTY', 'missing');
  const clean = ciBlockerFor('CLEAN', 'missing');
  assert.ok(dirty, 'expected a ci blocker on a DIRTY head');
  assert.ok(clean, 'expected a ci blocker on a CLEAN head');
  // `gate` and `detail` are unchanged by the hint.
  assert.equal(dirty.gate, 'ci');
  assert.equal(dirty.detail, clean.detail);
  assert.equal(clean.hint, undefined);
  const hint = String(dirty.hint);
  assert.ok(
    hint.includes('merge the PR base branch'),
    'hint should name the merge route by role',
  );
  assert.ok(!hint.includes('origin/main'), 'hint should not name origin/main');
  assert.doesNotMatch(hint, /\bmain\b/, 'hint should not name a fixed branch');
  assert.ok(hint.includes('DIRTY'), 'hint should name the DIRTY cause');
  // The blocker item must accept `hint` on its own, too.
  const blockerItemSchema = (
    readinessSchema as { properties: { blockers: { items: unknown } } }
  ).properties.blockers.items;
  assert.deepEqual(validate(dirty, blockerItemSchema), []);
});

test('computePreMergeReadinessBlockers: a DIRTY head with checks present gets no ci hint (#4097)', () => {
  const pending = ciBlockerFor('DIRTY', 'pending');
  assert.ok(pending, 'expected a ci blocker for a pending required check');
  assert.equal(pending.hint, undefined);
  assert.equal(ciBlockerFor('DIRTY', 'success'), undefined);
});

// #4097: the full summary, not only the blocker item, validates when a
// required check has no run on a DIRTY head. The clean fixture requires only
// `lint`; requiring `idd-doctor` as well leaves that check missing.
test('buildPreMergeReadinessSummary: a DIRTY head with a missing required check validates against the full schema (#4097)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (
    fixture.input.branchRules as Array<Record<string, unknown>>
  ).map((rule) =>
    rule.type === 'required_status_checks'
      ? {
          ...rule,
          parameters: {
            required_status_checks: [
              { context: 'lint' },
              { context: 'idd-doctor' },
            ],
          },
        }
      : rule,
  );
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      branchRules,
      mergeStateStatus: 'DIRTY',
      mergeable: 'CONFLICTING',
    },
    fixture.options,
  );

  const blockers = summary.blockers as Array<Record<string, unknown>>;
  const ciBlocker = blockers.find((b) => b.gate === 'ci');
  assert.ok(ciBlocker, 'expected a ci blocker');
  assert.match(String(ciBlocker.hint), /merge the PR base branch/);
  assert.deepEqual(validate(summary, readinessSchema), []);
});

// #3950 regression guard: a malformed watermark keeps its own reason and
// gets no hint, because the E1 next step covers only the missing and
// same-timestamp-count-growth reasons (#4124).
test('buildPreMergeReadinessSummary: malformed-watermark review-currency blocker has no hint', () => {
  const prHeadSha = '7777777777777777777777777777777777777777';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: [
            `<!-- review-watermark: claude-x claim-1 ${prHeadSha} none 0 none -->`,
            '_IDD note glued directly to the leading underscore, no space before it_',
          ].join('\n'),
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const blockers = summary.blockers as Array<Record<string, unknown>>;
  const blocker = blockers.find((b) => b.gate === 'review-currency');
  assert.ok(blocker, 'expected a review-currency blocker');
  assert.match(String(blocker.detail), /malformed-watermark$/);
  assert.equal(blocker.hint, undefined);
});

// #3950 regression guard: a fully current review produces no review-currency
// blocker at all, so the hint cannot leak into a passing summary.
test('buildPreMergeReadinessSummary: a proceed review-currency route adds no review-currency blocker', () => {
  const prHeadSha = '5555555555555555555555555555555555555555';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `<!-- review-watermark: claude-x claim-1 ${prHeadSha} none 0 none -->\n\n_claude-x: review watermark — IDD automation marker. Do not edit._`,
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  if (reviewCurrency.comparisonRoute !== 'proceed') {
    // The fixture is only a regression guard; a non-proceed route here means
    // the watermark fixture drifted, so fail loudly instead of passing.
    assert.fail(
      `fixture did not reach proceed: ${String(reviewCurrency.comparisonReason)}`,
    );
  }
  const blockers = summary.blockers as Array<Record<string, unknown>>;
  assert.equal(
    blockers.some((b) => b.gate === 'review-currency'),
    false,
  );
});

// #3249: a body-edited watermark is not merely a different kind of
// malformed -- it must read as though no watermark exists at all (the
// shape was never wrong, only its current trustworthiness), so the route
// stays the generic 'missing-watermark', not 'malformed-watermark'.
test('buildPreMergeReadinessSummary: an edited trusted review-watermark comment reads as absent (missing-watermark), not malformed', () => {
  const prHeadSha = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `<!-- review-watermark: claude-x claim-1 ${prHeadSha} none 0 none -->`,
          createdAt: '2026-08-02T00:00:00Z',
          updatedAt: '2026-08-02T01:00:00Z',
          lastEditedAt: '2026-08-02T01:00:00Z',
        },
      ],
    },
    {
      now: '2026-08-02T00:05:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(reviewCurrency.comparisonReason, 'missing-watermark');
});

// #3249: when an edited watermark is posted after a genuinely unedited one,
// the unedited watermark must still be found and used -- an edit on a
// LATER comment must not poison selection of an earlier, still-trustworthy
// one.
test('buildPreMergeReadinessSummary: an unedited review-watermark preceding a later edited one is still used', () => {
  const prHeadSha = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `<!-- review-watermark: claude-x claim-1 ${prHeadSha} none 0 none -->`,
          createdAt: '2026-08-02T00:00:00Z',
          lastEditedAt: null,
        },
        {
          author: { login: 'kurone-kito' },
          body: `<!-- review-watermark: claude-x claim-1 ${prHeadSha} none 0 none -->`,
          createdAt: '2026-08-02T00:10:00Z',
          updatedAt: '2026-08-02T01:00:00Z',
          lastEditedAt: '2026-08-02T01:00:00Z',
        },
      ],
    },
    {
      now: '2026-08-02T00:15:00Z',
      trustedMarkerLogins: ['kurone-kito'],
      expectedClaimId: 'claim-1',
    },
  );

  // The live snapshot matches the surviving (older, unedited) watermark
  // exactly, so the route proceeds instead of returning to E1.
  const reviewCurrency = summary.reviewCurrency as Record<string, unknown>;
  assert.equal(reviewCurrency.comparisonRoute, 'proceed');
});

test('buildPreMergeReadinessSummary: primaryBotLogin CHANGES_REQUESTED does not block via reviewer-approval counting', () => {
  const prHeadSha = '5555555555555555555555555555555555555555';
  const customBotLogin = 'my-custom-review-bot[bot]';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [
        {
          author: { login: customBotLogin },
          state: 'CHANGES_REQUESTED',
          commitId: prHeadSha,
          submittedAt: '2026-08-02T00:00:00Z',
        },
      ],
      changedFiles: ['README.md'],
      codeownersText: `* @${customBotLogin}\n`,
      branchRules: [
        {
          type: 'pull_request',
          parameters: { require_code_owner_review: true },
        },
      ],
      reviewDecision: 'REVIEW_REQUIRED',
    },
    {
      now: '2026-08-02T00:05:00Z',
      advisoryBotLogins: [],
      primaryBotLogin: customBotLogin,
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.deepEqual(reviewerStates.blockingChangesRequestedLogins, []);
});

// #1818 (C1 critique follow-up): the same wiring gap applied to the literal
// *default* primary bot login, not just a configured custom one --
// `isKnownReviewBot` never recognized the bare `copilot` form (only the
// `copilot-pull-request-reviewer*` forms), so a real caller like
// `collectPreMergeReadiness` (which always sources `primaryBotLogin`,
// defaulting to `'copilot'`) previously left a bare-`'copilot'` review
// uncounted as an advisory bot even under fully default/unconfigured policy.
// `isCopilotReviewerLogin` elsewhere in this file already treats `'copilot'`
// as a genuine Copilot login form, so excluding it here is the intended
// default-identity behavior, not a regression -- see the retroactive plan
// comment on the issue for the full record.
test('buildPreMergeReadinessSummary: the bare "copilot" default identity is excluded from human/codeowner approval counting under default primaryBotLogin', () => {
  const prHeadSha = '6666666666666666666666666666666666666666';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [
        {
          author: { login: 'copilot' },
          state: 'APPROVED',
          commitId: prHeadSha,
          submittedAt: '2026-08-02T00:00:00Z',
        },
      ],
      changedFiles: ['README.md'],
      codeownersText: '* @copilot\n',
      branchRules: [
        {
          type: 'pull_request',
          parameters: { require_code_owner_review: true },
        },
      ],
      reviewDecision: 'REVIEW_REQUIRED',
    },
    {
      now: '2026-08-02T00:05:00Z',
      // Mirrors collectPreMergeReadiness's real default: no advisoryBotLogins
      // configured, primaryBotLogin explicitly at its default value.
      advisoryBotLogins: [],
      primaryBotLogin: 'copilot',
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.equal(reviewerStates.humanApprovedCount, 0);
  assert.equal(reviewerStates.codeownerApprovalSatisfied, false);
});

// #1818 (Copilot review follow-up, PR #1826): unlike `buildAdvisoryWaitSummary`
// a few lines below in the same function (which normalizes and defaults
// `primaryBotLogin` to `DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN` when the option is
// omitted/blank), the initial `reviewerStateAdvisoryBotLogins` fix unioned
// `options.primaryBotLogin` directly -- an omitted option dropped out of the
// union entirely (`normalizeTrustedMarkerLogins` filters empty strings), so a
// caller that OMITS `primaryBotLogin` (relying on defaulting, unlike this
// file's own `collectPreMergeReadiness`, which always resolves a non-empty
// value) still would not classify a bare `'copilot'` review as advisory here.
// This test omits `primaryBotLogin` entirely (the previous test above passes
// it explicitly), proving the default-resolution path itself, not just the
// explicit-value path.
test('buildPreMergeReadinessSummary: bare "copilot" is excluded even when primaryBotLogin is omitted entirely (relies on default resolution)', () => {
  const prHeadSha = '8888888888888888888888888888888888888888';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [
        {
          author: { login: 'copilot' },
          state: 'APPROVED',
          commitId: prHeadSha,
          submittedAt: '2026-08-02T00:00:00Z',
        },
      ],
      changedFiles: ['README.md'],
      codeownersText: '* @copilot\n',
      branchRules: [
        {
          type: 'pull_request',
          parameters: { require_code_owner_review: true },
        },
      ],
      reviewDecision: 'REVIEW_REQUIRED',
    },
    {
      now: '2026-08-02T00:05:00Z',
      advisoryBotLogins: [],
      // primaryBotLogin intentionally omitted -- must still default.
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.equal(reviewerStates.humanApprovedCount, 0);
  assert.equal(reviewerStates.codeownerApprovalSatisfied, false);
});

// #1818 (C1 critique round 2 follow-up): the `codeownerApproved` narrowing
// (adding `review.isHuman` to its filter, see the change above) is a
// behavior change for EVERY advisory bot recognized as an "advisory bot"
// classification -- not just the primaryBotLogin cases covered above.
// `isKnownReviewBot` already recognized `coderabbitai[bot]` before this
// fix, so if such a bot is ever listed as a CODEOWNER, its own approval no
// longer satisfies `codeownerApprovalSatisfied` -- previously it did,
// since `codeownerApproved` never checked `isHuman`/`isAdvisoryBot` at all.
// Locking this in explicitly so the default-identity behavior change is
// covered by a named regression, not just inferred from the primaryBotLogin
// tests above.
test('buildPreMergeReadinessSummary: a default-recognized advisory bot (CodeRabbit) as sole CODEOWNER does not satisfy codeowner-approval', () => {
  const prHeadSha = '7777777777777777777777777777777777777777';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [
        {
          author: { login: 'coderabbitai[bot]' },
          state: 'APPROVED',
          commitId: prHeadSha,
          submittedAt: '2026-08-02T00:00:00Z',
        },
      ],
      changedFiles: ['README.md'],
      codeownersText: '* @coderabbitai[bot]\n',
      branchRules: [
        {
          type: 'pull_request',
          parameters: { require_code_owner_review: true },
        },
      ],
      reviewDecision: 'REVIEW_REQUIRED',
    },
    {
      now: '2026-08-02T00:05:00Z',
      advisoryBotLogins: [],
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.equal(reviewerStates.humanApprovedCount, 0);
  assert.equal(reviewerStates.codeownerApprovalSatisfied, false);
});

// #1837: unlike the tests above (which all deliberately use
// `reviewDecision: 'REVIEW_REQUIRED'` so `codeownerApprovalSatisfied` cannot
// be trivially satisfied by the aggregate alone), this test uses the exact
// scenario the issue describes: GitHub's own `reviewDecision` resolves
// `APPROVED` purely because a bot's review carries `state: 'APPROVED'` (the
// 2026-08-01 GitHub rollout described in #1818's background), with a
// `required_approving_review_count: 1` repo config -- the scenario the issue
// itself names as the one that actually needs this fix. Full review data is
// available to the caller (the normal `collectPreMergeReadiness` path,
// `reviewsUnreadable` omitted/defaulted false), so the classified data
// (`humanApprovedCount: 0`) must still block both gates despite the
// `APPROVED` aggregate.
test('buildPreMergeReadinessSummary: a bot-only APPROVED review does not satisfy codeowner/required-approval gates via the reviewDecision aggregate bypass when review data is classifiable', () => {
  const prHeadSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botLogin = 'coderabbitai[bot]';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [
        {
          author: { login: botLogin },
          state: 'APPROVED',
          commitId: prHeadSha,
          submittedAt: '2026-08-02T00:00:00Z',
        },
      ],
      changedFiles: ['README.md'],
      codeownersText: `* @${botLogin}\n`,
      branchRules: [
        {
          type: 'pull_request',
          parameters: {
            required_approving_review_count: 1,
            require_code_owner_review: true,
          },
        },
      ],
      // GitHub's own aggregate says APPROVED, but the only review backing
      // it is the bot's -- this is the bug scenario, not a legitimate pass.
      reviewDecision: 'APPROVED',
    },
    {
      now: '2026-08-02T00:05:00Z',
      advisoryBotLogins: [],
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.equal(reviewerStates.humanApprovedCount, 0);
  assert.equal(reviewerStates.codeownerApprovalSatisfied, false);
  assert.equal(reviewerStates.requiredApprovalsSatisfied, false);
});

// #1837: the mirror case -- when the caller genuinely could not
// fetch/classify individual reviews (`reviewsUnreadable: true`, `reviews`
// empty even though a bot approval exists server-side), GitHub's own
// aggregate `reviewDecision` remains the only available signal and must
// still satisfy both gates, exactly as it did before this fix. This proves
// the new signal is a real fallback, not a blanket removal of the bypass.
test('buildPreMergeReadinessSummary: reviewsUnreadable lets the reviewDecision aggregate satisfy codeowner/required-approval gates when the caller could not classify reviews', () => {
  const prHeadSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const botLogin = 'coderabbitai[bot]';
  const summary = buildPreMergeReadinessSummary(
    {
      prHeadSha,
      reviews: [],
      changedFiles: ['README.md'],
      codeownersText: `* @${botLogin}\n`,
      branchRules: [
        {
          type: 'pull_request',
          parameters: {
            required_approving_review_count: 1,
            require_code_owner_review: true,
          },
        },
      ],
      reviewDecision: 'APPROVED',
      reviewsUnreadable: true,
    },
    {
      now: '2026-08-02T00:05:00Z',
      advisoryBotLogins: [],
    },
  );

  const reviewerStates = summary.reviewerStates as Record<string, unknown>;
  assert.equal(reviewerStates.codeownerApprovalSatisfied, true);
  assert.equal(reviewerStates.requiredApprovalsSatisfied, true);
});

test('email-only CODEOWNERS rules still block codeowner approval', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: {
          require_code_owner_review: true,
        },
      },
    ],
    codeownersText: '*.js user@example.com\n',
    changedFiles: ['app.js'],
  });

  assert.equal(summary.codeownerApprovalSatisfied, false);
  assert.deepEqual(summary.unmatchedCodeownerFiles, []);
});

test('self-CODEOWNER diagnostic reports deadlock without bypass', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      { id: 1, current_user_can_bypass: 'never', bypass_actors: [] },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.deepEqual(summary.codeownerSelfApproval, {
    status: 'deadlock',
    reason: 'pr-author-is-only-direct-codeowner',
    prAuthorLogin: 'author',
    directCodeownerUserLogins: ['author'],
    codeownerTeamSlugs: [],
    requireCodeOwnerReview: true,
    codeownerApprovalSatisfied: false,
    bypassDetected: false,
    bypassMode: 'none',
    currentUserCanBypass: 'never',
    rulesetBypassUnreadable: false,
    prAuthorIsSoleEligibleCodeowner: true,
    codeownerEligibilityUnreadable: false,
  });
});

// #1380: when the sole-direct-codeowner-is-the-author ruleset's own detail
// read was masked-404 (unreadable), `bypass.detected` could not rule out an
// actual configured bypass -- asserting a *certain* `deadlock` would be an
// unjustified false-certainty diagnostic. Downgrade to the
// already-documented `possible_deadlock` instead.
test('self-CODEOWNER diagnostic downgrades a certain deadlock to possible_deadlock when the ruleset bypass detail is unreadable', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    // The one codeowner-requiring ruleset's own detail 404'd and was
    // dropped, so `branchRulesets` is empty even though a ruleset is
    // referenced by `branchRules`.
    branchRulesets: [],
    branchRulesetsUnreadable: true,
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.deepEqual(summary.codeownerSelfApproval, {
    status: 'possible_deadlock',
    reason: 'ruleset-bypass-unreadable',
    prAuthorLogin: 'author',
    directCodeownerUserLogins: ['author'],
    codeownerTeamSlugs: [],
    requireCodeOwnerReview: true,
    codeownerApprovalSatisfied: false,
    bypassDetected: false,
    bypassMode: 'none',
    currentUserCanBypass: 'unknown',
    rulesetBypassUnreadable: true,
    prAuthorIsSoleEligibleCodeowner: true,
    codeownerEligibilityUnreadable: false,
  });
});

// A globally unreadable ruleset detail that is *irrelevant* to this PR (no
// codeowner-requiring ruleset referenced at all) must not manufacture a
// diagnostic -- `rulesetBypassUnreadable` stays `false` and the existing
// deadlock-free `not_applicable` outcome is unaffected.
test('self-CODEOWNER diagnostic ignores an unreadable ruleset detail when no codeowner-requiring ruleset applies', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [],
    branchRulesets: [],
    branchRulesetsUnreadable: true,
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'not_applicable');
  assert.equal(summary.codeownerSelfApproval.rulesetBypassUnreadable, false);
});

// A relevant ruleset detail that *was* successfully read (bypass genuinely
// not detected, e.g. `current_user_can_bypass: 'never'`) must not be
// downgraded just because some *other*, unrelated ruleset in the same fetch
// was unreadable -- `detected` already ruling out this ruleset is real data,
// not an artifact of the drop.
test('self-CODEOWNER diagnostic keeps a certain deadlock when the relevant ruleset detail was actually read', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      { id: 1, current_user_can_bypass: 'never', bypass_actors: [] },
    ],
    // Some other, unrelated ruleset in the same fetch was unreadable, but
    // ruleset 1 (the only codeowner-requiring one) was fully read.
    branchRulesetsUnreadable: true,
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pr-author-is-only-direct-codeowner',
  );
  assert.equal(summary.codeownerSelfApproval.rulesetBypassUnreadable, false);
});

// #1380: two codeowner-requiring rulesets, only one of which 404'd on its
// detail read. `relevantRulesets.length` (1) falls short of
// `expectedRulesetCount` (2) -- the exact partial-drop shape the
// `relevantRulesets.length < expectedRulesetCount` formula (as opposed to a
// coarser `!detected` check) exists to detect.
test('self-CODEOWNER diagnostic reports unreadable when only one of several codeowner-requiring rulesets is missing', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
      {
        type: 'pull_request',
        ruleset_id: 2,
        parameters: { require_code_owner_review: true },
      },
    ],
    // Ruleset 2's detail 404'd and was dropped; ruleset 1 was fully read.
    branchRulesets: [
      { id: 1, current_user_can_bypass: 'never', bypass_actors: [] },
    ],
    branchRulesetsUnreadable: true,
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'possible_deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'ruleset-bypass-unreadable',
  );
  assert.equal(summary.codeownerSelfApproval.rulesetBypassUnreadable, true);
});

test('self-CODEOWNER diagnostic clears when another direct owner exists', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [{ current_user_can_bypass: 'never', bypass_actors: [] }],
    codeownersText: '* @author @reviewer\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'non-author-codeowner-available',
  );
  assert.deepEqual(summary.codeownerSelfApproval.directCodeownerUserLogins, [
    'author',
    'reviewer',
  ]);
});

test('self-CODEOWNER diagnostic requires eligible non-author direct owners when provided', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [{ current_user_can_bypass: 'never', bypass_actors: [] }],
    codeownersText: '* @author @outside-user\n',
    changedFiles: ['README.md'],
    eligibleCodeownerUserLogins: ['author'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pr-author-is-only-eligible-direct-codeowner',
  );
  assert.deepEqual(summary.codeownerSelfApproval.directCodeownerUserLogins, [
    'author',
    'outside-user',
  ]);
  assert.equal(summary.latestByAuthor.length, 0);
});

test('self-CODEOWNER diagnostic counts only eligible codeowner approvals when provided', () => {
  const summary = summarizeReviewerStates(
    [
      {
        author: { login: 'outside-user' },
        state: 'APPROVED',
        submittedAt: '2026-05-12T00:00:00Z',
      },
    ],
    {
      branchRules: [
        {
          type: 'pull_request',
          parameters: { require_code_owner_review: true },
        },
      ],
      codeownersText: '* @author @outside-user\n',
      changedFiles: ['README.md'],
      eligibleCodeownerUserLogins: ['author'],
      prAuthorLogin: 'author',
    },
  );

  assert.equal(summary.latestByAuthor[0].isCodeowner, false);
  assert.equal(summary.codeownerApprovalSatisfied, false);
  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
});

test('self-CODEOWNER diagnostic stays conservative when a team owner is present', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [{ current_user_can_bypass: 'never', bypass_actors: [] }],
    codeownersText: '* @author @org/reviewers\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'possible_deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'team-codeowner-ambiguous',
  );
  assert.deepEqual(summary.codeownerSelfApproval.codeownerTeamSlugs, [
    'org/reviewers',
  ]);
});

test('self-CODEOWNER diagnostic stays conservative when an email owner is present', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [{ current_user_can_bypass: 'never', bypass_actors: [] }],
    codeownersText: '* @author reviewer@example.com\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'possible_deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'email-codeowner-ambiguous',
  );
});

test('self-CODEOWNER diagnostic is not applicable when CODEOWNER review is disabled', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: false },
      },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'not_applicable');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'codeowner-review-not-required',
  );
});

test('self-CODEOWNER diagnostic clears when pull-request bypass is available', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'pull_request');
  // #1521: the genuine solo-CODEOWNER-deadlock topology -- the only shape
  // an F3 auto-`--admin` retry may key on.
  assert.equal(
    summary.codeownerSelfApproval.prAuthorIsSoleEligibleCodeowner,
    true,
  );
});

// #1521 multi-CODEOWNER safety property (required by the issue's
// acceptance criteria before the auto-`--admin` retry may become the
// distributed default): a genuinely outstanding review from a DIFFERENT,
// non-author codeowner must never be indistinguishable from the solo-author
// self-approval deadlock, even though both report `status: 'clear'` here
// (the general gate intentionally keeps its existing shape -- see the
// `applicableBypassDetected` branch in `summarizeCodeownerSelfApproval`,
// which fires before the non-author-owner check runs and is unaffected by
// this test). `prAuthorIsSoleEligibleCodeowner` is the narrow, additive
// discriminator: it is `false` here specifically because a real non-author
// codeowner exists, so a caller gating the retry on this field (in addition
// to `status`/`reason`) never fires while that owner's review is
// genuinely outstanding.
test('#1521: a non-author codeowner is not folded into the self-CODEOWNER-deadlock topology even when a bypass actor is also configured', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    codeownersText: '* @author @reviewer\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  // Unchanged general-gate shape: the bypass-detected branch still resolves
  // first, exactly as it does in the solo-owner case above.
  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  // The safety-critical discriminator: a real non-author codeowner
  // (`reviewer`) exists, so this is NOT the self-approval deadlock.
  assert.equal(
    summary.codeownerSelfApproval.prAuthorIsSoleEligibleCodeowner,
    false,
  );
});

test('#1521: a team codeowner alongside an author-only direct match is not a sole-eligible-codeowner topology', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    codeownersText: '* @author @org/reviewers\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  assert.equal(
    summary.codeownerSelfApproval.prAuthorIsSoleEligibleCodeowner,
    false,
  );
});

test('#1521: the sole-eligible-codeowner topology fact is exposed regardless of eligibility narrowing', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [{ current_user_can_bypass: 'never', bypass_actors: [] }],
    codeownersText: '* @author @outside-user\n',
    changedFiles: ['README.md'],
    eligibleCodeownerUserLogins: ['author'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
  assert.equal(
    summary.codeownerSelfApproval.prAuthorIsSoleEligibleCodeowner,
    true,
  );
});

// #1521 (Codex review on PR #1537): a transient/auth/rate-limit failure
// while reading a non-author codeowner's collaborator permission must
// never silently narrow the eligible set the same way a genuine 404
// ("not a collaborator") does -- doing so would make the PR author look
// like the sole eligible codeowner while a real co-owner's eligibility
// simply could not be confirmed.
test('resolveEligibleCodeownerUserLogins excludes a login on a genuine 404 (not a collaborator)', () => {
  const result = resolveEligibleCodeownerUserLogins(
    'o',
    'r',
    ['author', 'reviewer'],
    (login) => {
      if (login === 'author') {
        return 'write';
      }
      throw Object.assign(new Error('Command failed'), {
        stderr: 'gh: Not Found (HTTP 404)',
      });
    },
  );
  assert.deepEqual(result.eligible, ['author']);
  assert.equal(result.unreadable, false);
});

test('resolveEligibleCodeownerUserLogins flags unreadable on a transient failure instead of silently excluding the login', () => {
  const result = resolveEligibleCodeownerUserLogins(
    'o',
    'r',
    ['author', 'reviewer'],
    (login) => {
      if (login === 'author') {
        return 'write';
      }
      // 403 (rate limit / permission), not 404 -- cannot be told apart
      // from "genuinely not a collaborator" by the caller.
      throw Object.assign(new Error('Command failed'), {
        stderr: 'gh: API rate limit exceeded (HTTP 403)',
      });
    },
  );
  // 'reviewer' is still excluded from the eligible list (the caller has
  // no proof it IS eligible), but `unreadable: true` distinguishes this
  // from the genuine-404 case above.
  assert.deepEqual(result.eligible, ['author']);
  assert.equal(result.unreadable, true);
});

test('resolveEligibleCodeownerUserLogins flags unreadable on a network/timeout failure with no HTTP status at all', () => {
  const result = resolveEligibleCodeownerUserLogins(
    'o',
    'r',
    ['author', 'reviewer'],
    (login) => {
      if (login === 'author') {
        return 'write';
      }
      throw Object.assign(new Error('Command failed'), {
        stderr: 'connect ETIMEDOUT 140.82.0.0:443',
      });
    },
  );
  assert.deepEqual(result.eligible, ['author']);
  assert.equal(result.unreadable, true);
});

test('resolveEligibleCodeownerUserLogins is readable (unreadable: false) when every lookup succeeds or 404s', () => {
  const result = resolveEligibleCodeownerUserLogins(
    'o',
    'r',
    ['author', 'former-owner'],
    (login) => {
      if (login === 'author') {
        return 'write';
      }
      throw Object.assign(new Error('Command failed'), {
        stderr: 'gh: Not Found (HTTP 404)',
      });
    },
  );
  assert.deepEqual(result.eligible, ['author']);
  assert.equal(result.unreadable, false);
});

// #1521 crux: even though a narrowed eligible set makes the author LOOK
// like the sole eligible codeowner (exactly the shape the earlier
// solo-owner test asserts `true` for), `eligibleCodeownerUserLoginsUnreadable`
// must force `prAuthorIsSoleEligibleCodeowner` to `false` -- the multi-
// CODEOWNER safety property must hold even when the reason a co-owner
// looks absent is an unreadable lookup, not a genuine absence.
test('#1521: prAuthorIsSoleEligibleCodeowner is false when eligibility narrowing was unreadable, even with an otherwise-solo-looking set', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    codeownersText: '* @author @reviewer\n',
    changedFiles: ['README.md'],
    // As far as the (incomplete) eligible set can tell, only 'author' is
    // eligible -- this is the exact shape that otherwise reads as the
    // genuine solo-owner deadlock.
    eligibleCodeownerUserLogins: ['author'],
    eligibleCodeownerUserLoginsUnreadable: true,
    prAuthorLogin: 'author',
  });

  // The general gate is unaffected -- still 'clear' via the bypass actor,
  // matching every adopter repo's existing behavior.
  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  // The safety-critical discriminator fails closed on the unreadable flag.
  assert.equal(
    summary.codeownerSelfApproval.prAuthorIsSoleEligibleCodeowner,
    false,
  );
  assert.equal(
    summary.codeownerSelfApproval.codeownerEligibilityUnreadable,
    true,
  );
});

test('#1521: codeownerEligibilityUnreadable defaults to false and does not affect the true solo-owner case', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(
    summary.codeownerSelfApproval.codeownerEligibilityUnreadable,
    false,
  );
  assert.equal(
    summary.codeownerSelfApproval.prAuthorIsSoleEligibleCodeowner,
    true,
  );
});

test('self-CODEOWNER diagnostic clears when an always ruleset bypass is available', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'always',
        bypass_actors: [
          { actor_id: 44661432, actor_type: 'User', bypass_mode: 'always' },
        ],
      },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'ruleset-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'always');
});

test('self-CODEOWNER diagnostic keeps classic protection outside ruleset bypass', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    branchProtection: {
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
      },
    },
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pr-author-is-only-direct-codeowner',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, false);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'none');
  assert.equal(
    summary.codeownerSelfApproval.currentUserCanBypass,
    'pull_requests_only',
  );
});

test('self-CODEOWNER diagnostic honors classic pull request bypass allowances', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    branchProtection: {
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
        bypass_pull_request_allowances: {
          users: [{ login: 'author' }],
        },
      },
    },
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
    viewerLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'pull_request');
});

test('self-CODEOWNER diagnostic honors classic bypass without ruleset gates', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchProtection: {
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
        bypass_pull_request_allowances: {
          users: [{ login: 'author' }],
        },
      },
    },
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
    viewerLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'pull_request');
});

test('self-CODEOWNER diagnostic honors classic team bypass allowances', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchProtection: {
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
        bypass_pull_request_allowances: {
          teams: [{ slug: 'release-engineers' }],
        },
      },
    },
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
    viewerTeamSlugs: ['release-engineers'],
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'pull_request');
});

test('self-CODEOWNER diagnostic honors classic app bypass allowances', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        parameters: { require_code_owner_review: true },
      },
    ],
    branchProtection: {
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
        bypass_pull_request_allowances: {
          apps: [{ slug: 'idd-helper' }],
        },
      },
    },
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
    viewerAppSlug: 'idd-helper',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pull-request-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'pull_request');
});

test('ruleset detail path uses the source-specific endpoint', () => {
  assert.equal(
    resolveRulesetDetailPath(
      'repo-owner',
      'example',
      {
        ruleset_source_type: 'Repository',
      },
      101,
    ),
    'repos/repo-owner/example/rulesets/101',
  );
  assert.equal(
    resolveRulesetDetailPath(
      'repo-owner',
      'example',
      {
        ruleset_source_type: 'Organization',
        ruleset_source: 'platform-org',
      },
      102,
    ),
    'orgs/platform-org/rulesets/102',
  );
  assert.equal(
    resolveRulesetDetailPath(
      'repo-owner',
      'example',
      {
        ruleset_source_type: 'Enterprise',
        ruleset_source: 'platform-enterprise',
      },
      103,
    ),
    'enterprises/platform-enterprise/rulesets/103',
  );
});

test('self-CODEOWNER diagnostic fails closed when ruleset details are missing', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchProtection: {
      required_pull_request_reviews: {
        require_code_owner_reviews: true,
        bypass_pull_request_allowances: {
          users: [{ login: 'author' }],
        },
      },
    },
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
    viewerLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pr-author-is-only-direct-codeowner',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, false);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'none');
});

test('self-CODEOWNER diagnostic ignores unrelated ruleset bypasses', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 2,
        current_user_can_bypass: 'pull_requests_only',
        bypass_actors: [
          {
            actor_id: 44661432,
            actor_type: 'User',
            bypass_mode: 'pull_request',
          },
        ],
      },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'deadlock');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'pr-author-is-only-direct-codeowner',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, false);
  assert.equal(summary.codeownerSelfApproval.currentUserCanBypass, 'unknown');
});

test('self-CODEOWNER diagnostic accepts GitHub exempt bypass token', () => {
  const summary = summarizeReviewerStates([], {
    branchRules: [
      {
        type: 'pull_request',
        ruleset_id: 1,
        parameters: { require_code_owner_review: true },
      },
    ],
    branchRulesets: [
      {
        id: 1,
        current_user_can_bypass: 'exempt',
        bypass_actors: [
          { actor_id: 44661432, actor_type: 'User', bypass_mode: 'exempt' },
        ],
      },
    ],
    codeownersText: '* @author\n',
    changedFiles: ['README.md'],
    prAuthorLogin: 'author',
  });

  assert.equal(summary.codeownerSelfApproval.status, 'clear');
  assert.equal(
    summary.codeownerSelfApproval.reason,
    'ruleset-bypass-available',
  );
  assert.equal(summary.codeownerSelfApproval.bypassDetected, true);
  assert.equal(summary.codeownerSelfApproval.bypassMode, 'exempt');
  assert.equal(summary.codeownerSelfApproval.currentUserCanBypass, 'exempt');
});

test('mixed-precision timestamps compare by time instead of string order', () => {
  const headSha = 'a'.repeat(40);
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: `advisory-wait: kurone-kito ${headSha} 2026-05-12T00:00:00Z`,
          createdAt: '2026-05-12T00:00:00Z',
          author: { login: 'kurone-kito' },
          lastEditedAt: null,
        },
        {
          body: `advisory-wait: kurone-kito ${headSha} 2026-05-12T00:00:00.100Z`,
          createdAt: '2026-05-12T00:00:00.100Z',
          author: { login: 'kurone-kito' },
          lastEditedAt: null,
        },
      ],
      headSha,
      ['kurone-kito'],
    ).earliestSameHeadAt,
    '2026-05-12T00:00:00Z',
  );

  assert.equal(
    buildActivitySnapshotSummary({
      comments: [
        {
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          body: 'a',
          author: { login: 'reviewer' },
        },
        {
          createdAt: '2026-05-12T00:00:00.100Z',
          updatedAt: '2026-05-12T00:00:00.100Z',
          body: 'b',
          author: { login: 'reviewer' },
        },
      ],
      reviews: [],
      threads: [],
      checks: [],
    }).maxActivityUpdatedAt,
    '2026-05-12T00:00:00.100Z',
  );

  assert.equal(
    summarizeRegularCommentsForGate(
      [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'question',
          author: { login: 'reviewer' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:00.100Z',
          body: '**Accepted** — reply',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      { iddAgentLogins: ['idd-bot'] },
    ).count,
    0,
  );

  // kurone-kito/idd-skill#3265: both reviews carry a recognized body so
  // 'new' still wins on `submittedAt` recency, unaffected by the
  // recognized-shape filter this fixture does not otherwise exercise.
  assert.equal(
    findLastCopilotReviewCommit([
      {
        author: { login: 'copilot-pull-request-reviewer' },
        submittedAt: '2026-05-12T00:00:00Z',
        commitId: 'old',
        body: MINIMAL_V2_REVIEW_BODY,
      },
      {
        author: { login: 'copilot-pull-request-reviewer' },
        submittedAt: '2026-05-12T00:00:00.100Z',
        commitId: 'new',
        body: MINIMAL_V2_REVIEW_BODY,
      },
    ]),
    'new',
  );
});

// --- findLastCopilotReviewCommit / isCopilotErrorReviewBody (#3015) -------
//
// Mirrors the sibling #1880 false-empty-review class (that fix lives in
// review-clause.mts's `parseSuppressedCommentCount`, exercised via
// `resolveLatestCopilotReviewClause` in tests/advisory-convergence.test.mts):
// GitHub Copilot's "encountered an error and was unable to review this pull
// request" review also reports `itemCount` 0 (`comments.totalCount`) even
// though Copilot never reviewed the diff at all, so it must not win the
// `LAST_COPILOT_COMMIT == PR_HEAD_SHA` short-circuit either. Observed live on
// PR #3013 (issue #2986, commit 46bfb73b).

const COPILOT_ERROR_REVIEW_BODY =
  'Copilot encountered an error and was unable to review this pull ' +
  'request. You can try again by re-requesting a review.';

test('isCopilotErrorReviewBody matches only the exact observed Copilot error-review template', () => {
  assert.equal(isCopilotErrorReviewBody(COPILOT_ERROR_REVIEW_BODY), true);
  // Case-insensitive and tolerant of incidental whitespace differences.
  assert.equal(
    isCopilotErrorReviewBody(`  ${COPILOT_ERROR_REVIEW_BODY.toUpperCase()}  `),
    true,
  );
  assert.equal(isCopilotErrorReviewBody(''), false);
  assert.equal(isCopilotErrorReviewBody(null), false);
  assert.equal(isCopilotErrorReviewBody(undefined), false);
  // Must NOT broadly match any body containing "error" -- only the exact
  // observed template, per the issue's own explicit guardrail.
  assert.equal(
    isCopilotErrorReviewBody(
      'This change introduces an off-by-one error in the loop bound.',
    ),
    false,
  );
  // A genuine review body that merely quotes the template amid other prose
  // must not match either -- whole-body equality, not a substring search.
  assert.equal(
    isCopilotErrorReviewBody(
      `${COPILOT_ERROR_REVIEW_BODY} (quoted for the test fixture)`,
    ),
    false,
  );
});

test('findLastCopilotReviewCommit: skips a Copilot error review when it is the ONLY Copilot signal (#3015)', () => {
  assert.equal(
    findLastCopilotReviewCommit([
      {
        author: { login: 'copilot-pull-request-reviewer' },
        submittedAt: '2026-05-12T00:00:00Z',
        commitId: 'head-sha',
        body: COPILOT_ERROR_REVIEW_BODY,
      },
    ]),
    '',
  );
});

test("findLastCopilotReviewCommit: an error review does not mask an earlier genuine review's commit_id (#3015)", () => {
  assert.equal(
    findLastCopilotReviewCommit([
      // kurone-kito/idd-skill#3265: carries a recognized body so it still
      // counts as the earlier genuine review under the recognized-shape
      // filter.
      {
        author: { login: 'copilot-pull-request-reviewer' },
        submittedAt: '2026-05-12T00:00:00Z',
        commitId: 'old-genuine',
        body: MINIMAL_V2_REVIEW_BODY,
      },
      {
        author: { login: 'copilot-pull-request-reviewer' },
        submittedAt: '2026-05-12T00:00:00.100Z',
        commitId: 'head-sha',
        body: COPILOT_ERROR_REVIEW_BODY,
      },
    ]),
    'old-genuine',
  );
});

test('summarizeAdvisoryWaitMarkers: an advisory-reroll: marker (#1511) is never counted -- separate marker family, distinct from REQUEST_CAP', () => {
  const headSha = 'a'.repeat(40);
  const summary = summarizeAdvisoryWaitMarkers(
    [
      {
        body: `advisory-reroll: kurone-kito ${headSha} 2026-05-12T00:00:00Z`,
        createdAt: '2026-05-12T00:00:00Z',
        author: { login: 'kurone-kito' },
      },
    ],
    headSha,
    ['kurone-kito'],
  );
  assert.equal(summary.sameHeadMarkerCount, 0);
  assert.equal(summary.sameHeadMarkerPresent, false);
  assert.equal(summary.requestMarkerCount, 0);
  assert.equal(summary.earliestSameHeadAt, '');
});

test('latest gating reviews compare timestamps by parsed time', () => {
  const latest = indexLatestGatingReviewsByAuthor([
    {
      author: { login: 'reviewer' },
      state: 'APPROVED',
      submittedAt: '2026-05-12T01:00:00Z',
    },
    {
      author: { login: 'reviewer' },
      state: 'CHANGES_REQUESTED',
      submittedAt: '2026-05-12T01:00:00.100Z',
    },
  ]);

  assert.equal(latest.get('reviewer')?.state, 'CHANGES_REQUESTED');
});

test('latest gating reviews ignore invalid timestamps when a valid review exists', () => {
  const latest = indexLatestGatingReviewsByAuthor([
    {
      author: { login: 'reviewer' },
      state: 'APPROVED',
      submittedAt: '2026-05-12T01:00:00Z',
    },
    {
      author: { login: 'reviewer' },
      state: 'CHANGES_REQUESTED',
      submittedAt: '',
    },
  ]);

  assert.equal(latest.get('reviewer')?.state, 'APPROVED');
});

test('latest gating reviews keep blocking reviews when only updatedAt is valid', () => {
  const latest = indexLatestGatingReviewsByAuthor([
    {
      author: { login: 'reviewer' },
      state: 'CHANGES_REQUESTED',
      submittedAt: '',
      updatedAt: '2026-05-12T01:00:00Z',
    },
  ]);

  assert.equal(latest.get('reviewer')?.state, 'CHANGES_REQUESTED');
  assert.equal(latest.get('reviewer')?.submittedAt, '2026-05-12T01:00:00Z');
});

test('regular comment gate only keeps comments after the latest IDD reply', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: 'first',
        author: { login: 'reviewer-a' },
      },
      {
        id: 2,
        createdAt: '2026-05-12T00:00:01Z',
        body: 'second',
        author: { login: 'reviewer-b' },
      },
      {
        id: 3,
        createdAt: '2026-05-12T00:00:02Z',
        body: '**Accepted** — reply',
        author: { login: 'idd-bot' },
        lastEditedAt: null,
      },
      {
        id: 4,
        createdAt: '2026-05-12T00:00:03Z',
        body: 'third',
        author: { login: 'reviewer-c' },
      },
    ],
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['4'],
  );
});

test('regular comment gate keeps same-second comments when no strictly later IDD reply exists', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: 'first',
        author: { login: 'reviewer-a' },
      },
      {
        id: 2,
        createdAt: '2026-05-12T00:00:00Z',
        body: '**Accepted** — reply',
        author: { login: 'idd-bot' },
        lastEditedAt: null,
      },
    ],
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['1'],
  );
});

test('regular comment gate keeps comments later in the same second as the latest IDD reply', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: '**Accepted** — reply',
        author: { login: 'idd-bot' },
        lastEditedAt: null,
      },
      {
        id: 2,
        createdAt: '2026-05-12T00:00:00Z',
        body: 'follow-up',
        author: { login: 'reviewer-a' },
      },
    ],
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['2'],
  );
});

test('regular comment gate keeps advisory bot comments after the latest IDD reply', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: 'first',
        author: { login: 'reviewer-a' },
      },
      {
        id: 2,
        createdAt: '2026-05-12T00:00:01Z',
        body: '**Accepted** — reply',
        author: { login: 'idd-bot' },
        lastEditedAt: null,
      },
      {
        id: 3,
        createdAt: '2026-05-12T00:00:02Z',
        body: 'please address this bot finding',
        author: { login: 'chatgpt-codex-connector[bot]' },
      },
    ],
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['3'],
  );
});

test('regular comment gate reopens comments edited after the latest IDD reply', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        updatedAt: '2026-05-12T00:00:03Z',
        body: 'clarified feedback',
        author: { login: 'reviewer-a' },
      },
      {
        id: 2,
        createdAt: '2026-05-12T00:00:01Z',
        body: '**Accepted** — reply',
        author: { login: 'idd-bot' },
        lastEditedAt: null,
      },
    ],
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['1'],
  );
});

test('regular comment gate skips resolved CodeRabbit summary comments', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\nNo actionable comments were generated.',
        author: { login: 'coderabbitai[bot]' },
      },
    ],
    { threads: [] },
  );

  assert.equal(summary.count, 0);
});

test('regular comment gate keeps untrusted forced-handoff marker-shaped comments', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: '<!-- forced-handoff: {} -->\n\nPlease verify this marker by a maintainer.',
        author: { login: 'external-user' },
      },
    ],
    {
      trustedMarkerLogins: ['idd-bot'],
    },
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['1'],
  );
});

test('regular comment gate ignores trusted forced-handoff operational markers', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: [
          '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"maintainer","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
          '',
          'Forced handoff approved by maintainer.',
        ].join('\n'),
        author: { login: 'maintainer' },
      },
    ],
    {
      trustedMarkerLogins: ['maintainer'],
    },
  );

  assert.equal(summary.count, 0);
});

test('regular comment gate keeps forced-handoff markers visible without explicit trust', () => {
  const summary = summarizeRegularCommentsForGate(
    [
      {
        id: 1,
        createdAt: '2026-05-12T00:00:00Z',
        body: [
          '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"maintainer","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
          '',
          'Forced handoff approved by maintainer.',
        ].join('\n'),
        author: { login: 'maintainer' },
      },
    ],
    {},
  );

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['1'],
  );
});

test('disposition evidence accepts an unmarked IDD-agent reply to a regular human comment (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'please address',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:01Z',
          body: 'Thanks, updating now.',
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
  assert.equal(summary.missingRegularCommentCount, 0);
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence still requires a disposition for an advisory-bot regular comment with unmarked prose (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n\nWalkthrough.',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:01Z',
          body: 'Thanks, updating now.',
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

test('disposition evidence treats PATH A and PATH B as complete when both have markers', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'human feedback',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:01Z',
          body: '**Accepted** — fixed in abc123',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
        {
          id: 3,
          createdAt: '2026-05-12T00:00:02Z',
          body: 'advisory note',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 4,
          createdAt: '2026-05-12T00:00:03Z',
          body: '**Rejected** — advisory acknowledged',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
  assert.equal(summary.missingRegularCommentCount, 0);
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence IDD-scopes advisory-bot resolution at the gate', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n\nWalkthrough.',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
      threads: [
        {
          id: 'BT-1',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T00:00:01Z',
                body: 'consider renaming this',
              },
              // Resolved only by a reviewer-authored marker — not an IDD agent.
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:02Z',
                body: '**Accepted** — done',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );

  // The CodeRabbit summary is "resolved" only by a reviewer-authored marker,
  // which the IDD-scoped gate must not accept, so the summary is still flagged.
  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

test('disposition evidence pairs trailing markers 1:1 across regular comments', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'first concern',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:01Z',
          body: 'second concern',
          author: { login: 'reviewer-b' },
        },
        // A single trailing disposition can address only ONE of the two.
        {
          id: 3,
          createdAt: '2026-05-12T00:00:02Z',
          body: '**Accepted** — addressed',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

test('disposition evidence clears two regular comments when each has its own marker', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'first concern',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:01Z',
          body: 'second concern',
          author: { login: 'reviewer-b' },
        },
        {
          id: 3,
          createdAt: '2026-05-12T00:00:02Z',
          body: '**Accepted** — first addressed',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
        {
          id: 4,
          createdAt: '2026-05-12T00:00:03Z',
          body: '**Rejected** — second declined',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingRegularCommentCount, 0);
});

test('disposition evidence blocks unresolved threads without fresh disposition markers', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-1',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'need change',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.blockingCount, 1);
  assert.equal(summary.missingRegularCommentCount, 0);
  assert.equal(summary.missingThreadCount, 1);
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence treats a reviewer-authored Accepted marker on a human thread as presence-only (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-2',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix',
              },
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:01Z',
                body: '**Accepted** — looks good now',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence treats unmarked human prose on a human-authored thread as presence-only (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-human-lgtm',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix the naming',
              },
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:02Z',
                body: 'LGTM, the rename looks good',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'], trustedMarkerLogins: ['maintainer'] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence still flags a human-authored thread with no reply (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-human-open',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix the naming',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreadCount, 1);
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence still flags a Copilot thread whose only reply is unmarked human prose (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-copilot-ok',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'copilot' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'consider extracting this helper',
              },
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:02Z',
                body: 'ok',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreadCount, 1);
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence clears a Copilot thread with a stamped Accepted reply (#2139)', () => {
  const stamp = renderReviewReplyStamp();
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-copilot-stamped',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'copilot' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'consider extracting this helper',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:00:02Z',
                body: `**Accepted** — extracted in abc123\n\n${stamp}`,
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence clears a Copilot thread with a legacy trusted Accepted reply (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-copilot-legacy',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'copilot' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'consider extracting this helper',
              },
              {
                author: { login: 'maintainer' },
                createdAt: '2026-05-12T00:00:02Z',
                body: '**Accepted** — extracted in abc123',
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      trustedMarkerLogins: ['maintainer'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence keeps freshness after an IDD reply even if later human prose arrives (#2139)', () => {
  const stamp = renderReviewReplyStamp();
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-stale-then-human',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix the naming',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:00:02Z',
                body: `**Accepted** — renamed in abc\n\n${stamp}`,
              },
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:04Z',
                body: 'please reopen — still a problem',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

// #3244: `hasFreshDisposition` no longer honors the review-reply stamp
// regardless of author -- it only ever narrows who counts as an IDD
// disposition author (#2135's "only makes the gate stricter" design
// intent), never widens it. `isIddOriginatedThreadReply`'s own
// presence-only classification (below, still author-blind by design) is
// untouched, so the custom-`markerPrefix` coverage moves there instead of
// exercising a now-removed `hasFreshDisposition` option.
test('disposition evidence keeps a human-authored thread open when a later reply carries only the review-reply stamp under a custom markerPrefix (#3244)', () => {
  const stamp = renderReviewReplyStamp('org-project');
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-custom-prefix-stamp-only',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix the naming',
              },
              {
                // No `**Accepted**`/`**Rejected**` prefix -- the stamp
                // alone still makes this reply IDD-originated
                // (`isIddOriginatedThreadReply`), so it is NOT
                // presence-only, and the thread still lacks any actual
                // disposition.
                author: { login: 'someone-else' },
                createdAt: '2026-05-12T00:00:02Z',
                body: `just a follow-up note\n\n${stamp}`,
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'], markerPrefix: 'org-project' },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreadCount, 1);
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence treats the same human-authored reply as presence-only once the stamp is removed (#3244)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-custom-prefix-no-stamp',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix the naming',
              },
              {
                author: { login: 'someone-else' },
                createdAt: '2026-05-12T00:00:02Z',
                body: 'just a follow-up note',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'], markerPrefix: 'org-project' },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence keeps a Copilot thread open when a stamped Accepted reply comes from an untrusted, non-PR-author account (#3244)', () => {
  const stamp = renderReviewReplyStamp('org-project');
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-untrusted-stamped-accept',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'copilot' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'consider extracting this helper',
              },
              {
                author: { login: 'someone-else' },
                createdAt: '2026-05-12T00:00:02Z',
                body: `**Accepted** — extracted in abc123\n\n${stamp}`,
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'], markerPrefix: 'org-project' },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreadCount, 1);
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence keeps a Copilot thread open when the stamped Accepted reply is posted by an untrusted PR author (#3244)', () => {
  const stamp = renderReviewReplyStamp('org-project');
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-untrusted-pr-author-stamped-accept',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'copilot' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'consider extracting this helper',
              },
              {
                author: { login: 'someone-else' },
                createdAt: '2026-05-12T00:00:02Z',
                body: `**Accepted** — extracted in abc123\n\n${stamp}`,
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      markerPrefix: 'org-project',
      prAuthorLogin: 'someone-else',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreadCount, 1);
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence classifies a trusted maintainer LGTM as a human reply (#2139)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-maintainer-lgtm',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please fix the naming',
              },
              {
                author: { login: 'maintainer' },
                createdAt: '2026-05-12T00:00:02Z',
                body: 'LGTM',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      trustedMarkerLogins: ['maintainer'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence accepts a resolved Rejection-confirmed-by-maintainer marker', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-amd',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'this is wrong',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:05:00Z',
                body: '**Rejection confirmed by maintainer** — out of scope; tracked separately.',
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence rejects a Rejection-confirmed marker on an unresolved thread', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-amd-open',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'this is wrong',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:05:00Z',
                body: '**Rejection confirmed by maintainer** — out of scope.',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(
    summary.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
});

test('disposition evidence skips a resolved out-of-snapshot thread before the boundary', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-old',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'old feedback resolved out of band',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'], snapshotBoundaryAt: '2026-05-12T01:00:00Z' },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence still blocks a resolved thread reopened after the boundary', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-reopened',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T02:00:00Z',
                body: 'new feedback after the snapshot',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'], snapshotBoundaryAt: '2026-05-12T01:00:00Z' },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].reason, 'missing-fresh-disposition');
});

// #3670: a plain-prose correction after a marker-first reply is feedback, not a
// disposition, so it re-opens the thread -- and the entry now says what clears
// it. Fixtures carry `lastEditedAt: null` on every IDD reply: an absent field
// reads as an unknown edit state and the reply would not count at all.
function thread3670(options: {
  correction?: boolean;
  replyAfterCorrection?: boolean;
}) {
  const nodes: Record<string, unknown>[] = [
    {
      author: { login: 'reviewer-a' },
      createdAt: '2026-05-12T00:00:00Z',
      body: 'please reconsider this',
    },
    {
      author: { login: 'idd-bot' },
      createdAt: '2026-05-12T00:30:00Z',
      body: '**Accepted** — fixed in abc1234',
      lastEditedAt: null,
    },
  ];
  if (options.correction) {
    nodes.push({
      author: { login: 'idd-bot' },
      createdAt: '2026-05-12T01:00:00Z',
      body: 'Correction: the fix is actually in def5678, not abc1234.',
      lastEditedAt: null,
    });
  }
  if (options.replyAfterCorrection) {
    nodes.push({
      author: { login: 'idd-bot' },
      createdAt: '2026-05-12T01:30:00Z',
      body: '**Accepted** — fixed in def5678 (correcting the earlier SHA)',
      lastEditedAt: null,
    });
  }
  return {
    id: 'thread-3670',
    isResolved: true,
    comments: { pageInfo: { hasNextPage: false }, nodes },
  };
}

test('a plain-prose correction after a marker-first reply reports missing-fresh-disposition with a hint, and a new marker-first reply clears it (#3670)', () => {
  const summarize = (thread: ReturnType<typeof thread3670>) =>
    summarizeDispositionEvidenceForGate(
      { comments: [], threads: [thread] },
      { iddAgentLogins: ['idd-bot'] },
    );

  // Control: the marker-first reply alone satisfies the thread.
  const control = summarize(thread3670({}));
  assert.equal(control.route, 'proceed');
  assert.equal(control.missingThreadCount, 0);

  const stale = summarize(thread3670({ correction: true }));
  assert.equal(stale.route, 'return-to-e1');
  assert.equal(stale.missingThreadCount, 1);
  const entry = stale.missingThreads[0];
  assert.equal(entry.reason, 'missing-fresh-disposition');
  assert.equal(entry.ackOnlyPostDisposition, false);
  assert.equal(entry.hint, STALE_THREAD_DISPOSITION_HINT);
  assert.match(entry.hint ?? '', /NEW marker-first/);
  assert.match(entry.hint ?? '', /plain-prose reply/);

  // A new marker-first reply after the correction clears it.
  const cleared = summarize(
    thread3670({ correction: true, replyAfterCorrection: true }),
  );
  assert.equal(cleared.route, 'proceed');
  assert.equal(cleared.missingThreadCount, 0);
});

test('the stale-disposition hint also covers an advisory-bot thread whose newest reply is not a recognized ack (#3670)', () => {
  // A no-new-content bot reply in an unrecognized shape is not ack-only, so the
  // entry still blocks and carries the hint -- which sends a repeating such
  // reply to a hold comment rather than another disposition.
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-bot',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'Consider handling the empty case here.',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Accepted** — fixed in abc1234',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T01:00:00Z',
                body: 'Verified the change against the diff; looks good to me.',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );
  assert.equal(summary.route, 'return-to-e1');
  const entry = summary.missingThreads[0];
  assert.equal(entry.reason, 'missing-fresh-disposition');
  assert.equal(entry.ackOnlyPostDisposition, false);
  assert.equal(entry.hint, STALE_THREAD_DISPOSITION_HINT);
  assert.match(entry.hint ?? '', /post a hold comment/);
});

test('the stale-disposition hint covers an unresolved thread and skips incomplete and ack-only entries (#3670)', () => {
  // An unresolved thread that never got a disposition.
  const unresolved = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-unresolved',
          isResolved: false,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );
  assert.equal(
    unresolved.missingThreads[0].reason,
    'unresolved-without-fresh-disposition',
  );
  assert.equal(
    unresolved.missingThreads[0].hint,
    STALE_THREAD_DISPOSITION_HINT,
  );

  // An incomplete comment page cannot say what to post, so it gets no hint.
  const incomplete = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-incomplete',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: true },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
            ],
          },
        },
      ],
    },
    { iddAgentLogins: ['idd-bot'] },
  );
  assert.equal(
    incomplete.missingThreads[0].reason,
    'incomplete-thread-comments',
  );
  assert.equal(Object.hasOwn(incomplete.missingThreads[0], 'hint'), false);

  // An ack-only entry follows the courtesy-ack convergence rule (a
  // no-new-content advisory-bot reply needs a hold, not a re-posted
  // disposition), so a hint to post a new reply must not appear on it.
  const ackOnly = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-ack',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T02:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );
  assert.equal(ackOnly.missingThreads[0].ackOnlyPostDisposition, true);
  assert.equal(Object.hasOwn(ackOnly.missingThreads[0], 'hint'), false);
});

test('disposition evidence flags an ack-only-post-disposition resolved thread without changing the route (#978)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-ack',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T02:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  // The backstop verdict is unchanged: the thread still blocks.
  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.blockingCount, 1);
  assert.equal(summary.missingThreads[0].reason, 'missing-fresh-disposition');
  // The advisory-only diagnostic recognizes the post-disposition bot ack.
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, true);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, true);
});

test('disposition evidence recognizes a post-disposition ack across the advisory-bot [bot] suffix (#1118)', () => {
  // CodeRabbit configured suffixless whose courtesy ack arrives suffixed
  // (or vice-versa) must still be recognized as ack-only — the pre-#1118
  // raw Set.has() lookup missed it and forced a needless return-to-e1.
  // Uses CodeRabbit's own login (not a fictional generic bot) since #2641
  // (round 4) additionally requires the author to be CodeRabbit specifically.
  const make = (configLogin: string, ackAuthorLogin: string) =>
    summarizeDispositionEvidenceForGate(
      {
        comments: [],
        threads: [
          {
            id: 'thread-ack',
            isResolved: true,
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  author: { login: 'reviewer-a' },
                  createdAt: '2026-05-12T00:00:00Z',
                  body: 'please reconsider this',
                },
                {
                  author: { login: 'idd-bot' },
                  createdAt: '2026-05-12T00:30:00Z',
                  body: '**Rejected** — verified: not applicable here',
                  lastEditedAt: null,
                },
                {
                  author: { login: ackAuthorLogin },
                  createdAt: '2026-05-12T02:00:00Z',
                  body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
                },
              ],
            },
          },
        ],
      },
      {
        iddAgentLogins: ['idd-bot'],
        advisoryBotLogins: [configLogin],
        snapshotBoundaryAt: '2026-05-12T01:00:00Z',
      },
    );

  for (const [configLogin, ackAuthorLogin] of [
    ['coderabbitai', 'coderabbitai[bot]'],
    ['coderabbitai[bot]', 'coderabbitai'],
  ] as const) {
    const summary = make(configLogin, ackAuthorLogin);
    assert.equal(
      summary.missingThreads[0].ackOnlyPostDisposition,
      true,
      `config ${configLogin} should ack-classify ${ackAuthorLogin}`,
    );
    assert.equal(summary.soleCauseAckOnlyPostDisposition, true);
  }
});

test('disposition evidence does not flag a resolved thread with substantive post-disposition feedback (#978)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-substantive',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T02:00:00Z',
                body: 'No, this is still wrong — please fix it.',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, false);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, false);
});

// #1313 background: an advisory bot editing its own already-dispositioned
// thread finding in place (e.g. appending a cosmetic "addressed" badge)
// used to spuriously re-block `missing-fresh-disposition`. A first attempt
// taught `hasFreshDisposition` to date such edits by `createdAt`, but a
// maintainer-reviewed finding showed that mechanism cannot distinguish a
// cosmetic edit from the bot silently changing the substance of the
// finding (GitHub's API exposes no revision diff), which would let a
// genuinely new finding bypass the merge gate. The maintainer decision was
// to revert `hasFreshDisposition`/`effectiveThreadCommentActivityAt` to
// their original fail-closed, `updatedAt`-preferring behavior (any bot
// edit -- cosmetic or substantive -- still re-blocks mechanically), and
// instead surface "in-place-edit-only, no distinguishable new content" as
// a NARROWER advisory-only diagnostic alongside the existing #978
// `ackOnlyPostDisposition` / `soleCauseAckOnlyPostDisposition` signal, so
// an agent can verify the current comment body and deterministically
// override per-instance rather than the mechanism silently trusting it.

test('hasFreshDisposition still re-blocks when a bot edits its own thread finding in place after disposition (#1313)', () => {
  const thread = {
    id: 'thread-bot-edit',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'coderabbitai[bot]' },
          createdAt: '2026-05-12T00:00:00Z',
          // In-place edit: updatedAt bumped past the disposition below by a
          // cosmetic self-edit (e.g. an "addressed" badge), createdAt unchanged.
          updatedAt: '2026-05-12T02:00:00Z',
          body: '**Potential issue**: this needs a null check.',
        },
        {
          author: { login: 'idd-bot' },
          createdAt: '2026-05-12T00:30:00Z',
          body: '**Rejected** — verified: not applicable here',
        },
      ],
    },
  };

  // No isAdvisoryBot option exists anymore: hasFreshDisposition always dates
  // by updatedAt (the original, fail-closed behavior), so this still blocks.
  const fresh = hasFreshDisposition(thread, {
    isDispositionAuthor: (login) => login === 'idd-bot',
  });

  assert.equal(fresh, false);
});

test('disposition evidence still blocks but flags in-place-edit-only when a bot thread finding is edited after disposition (#1313)', () => {
  // #2641 narrows this signal to an edited reply that ALSO matches the
  // known ack template -- an edited substantive finding no longer
  // qualifies (fail-closed), so this fixture uses an ack-shaped body
  // rather than the original pre-#2641 `**Potential issue**...` body. The
  // pre-disposition `createdAt` (00:00, before the 00:30 disposition) is a
  // synthetic timeline kept only so the in-place-edit *timing* path
  // (createdAt <= disposition < updatedAt) stays exercised independently
  // of #2641's template-matching dimension.
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-edit',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T00:00:00Z',
                updatedAt: '2026-05-12T02:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  // The mechanical gate still blocks -- no silent override.
  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.blockingCount, 1);
  assert.equal(summary.missingThreads[0].reason, 'missing-fresh-disposition');
  // The advisory-only diagnostics recognize the specific pattern: a pure
  // advisory-bot ack (#978) that is ALSO an edit of pre-existing content.
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, true);
  assert.equal(summary.missingThreads[0].inPlaceEditOnly, true);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, true);
  assert.equal(summary.soleCauseInPlaceEditOnly, true);
});

test('disposition evidence does not flag in-place-edit-only for a genuinely new bot comment (#1313)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-bot-new',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T00:00:00Z',
                body: '**Potential issue**: this needs a null check.',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                // A genuinely new reply (its own fresh createdAt, not an
                // edit of the original finding) is still recognized as a
                // known-template #978 ack-only courtesy comment, but must
                // NOT be classified as an in-place edit of pre-existing
                // content.
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T02:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, true);
  assert.equal(summary.missingThreads[0].inPlaceEditOnly, false);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, true);
  assert.equal(summary.soleCauseInPlaceEditOnly, false);
});

test('disposition evidence does not flag ack-only or in-place-edit-only for a non-advisory-bot edit (#1313)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-human-edit',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                // A human reviewer's in-place edit is unaffected: still
                // dated by updatedAt (unchanged behavior), and never
                // eligible for either advisory-only diagnostic since the
                // author is not a configured advisory bot.
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                updatedAt: '2026-05-12T02:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                lastEditedAt: null,
                body: '**Rejected** — verified: not applicable here',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, false);
  assert.equal(summary.missingThreads[0].inPlaceEditOnly, false);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, false);
  assert.equal(summary.soleCauseInPlaceEditOnly, false);
});

// ---------------------------------------------------------------------------
// #3269: verified-cosmetic-edit dating. hasFreshDisposition/
// effectiveThreadCommentActivityAt now date an advisory-bot thread comment
// by createdAt (explicit lastEditedAt: null) or by the last NON-cosmetic
// revision's own editedAt (a bounded, attached userContentEdits history),
// rather than always falling back to updatedAt -- see that function's own
// doc comment in protocol-helpers.mts. Every fixture below models real
// GraphQL userContentEdits revisions fetched live from
// kurone-kito/idd-skill PR #3160, #3154, and #3196 while authoring this
// issue (2026-09-24/25) -- comment/thread ids and every timestamp are the
// real ones; body TEXT is abbreviated from the real (multi-kilobyte)
// CodeRabbit payload down to the structural elements the classifier
// actually reads (a finding sentence, the marker HTML comment, the
// "Addressed in commit(s)" resolution line).
// ---------------------------------------------------------------------------

/** Builds an abbreviated CodeRabbit finding body matching the real
 * structural shape `isVisibleTextAppendOnly` /
 * `isOnlyAllowlistedMarkerCommentDiff` read: a finding sentence, then the
 * `auto-generated comment`/`auto-generated reply` marker HTML comment,
 * optionally followed by the "Addressed in commit(s)" resolution line.
 * #3663: `trailingMarkerVariant` optionally adds a SECOND marker after the
 * resolution line (CodeRabbit's current reply shape: the leading marker,
 * the resolution line, then a fresh trailing marker). It is a separate
 * HTML comment, so it changes the body's comment count. */
function coderabbitFindingBody(
  findingText: string,
  markerVariant: 'comment' | 'reply',
  appendedResolutionLine?: string,
  trailingMarkerVariant?: 'comment' | 'reply',
): string {
  const markerFor = (variant: 'comment' | 'reply'): string =>
    variant === 'comment'
      ? '<!-- This is an auto-generated comment by CodeRabbit -->'
      : '<!-- This is an auto-generated reply by CodeRabbit -->';
  const withMarker = `${findingText}\n\n${markerFor(markerVariant)}`;
  const withResolution = appendedResolutionLine
    ? `${withMarker}\n\n${appendedResolutionLine}`
    : withMarker;
  return trailingMarkerVariant
    ? `${withResolution}\n\n${markerFor(trailingMarkerVariant)}`
    : withResolution;
}

test('hasFreshDisposition: PR #3160 thread PRRT_kwDOSWpaqs6kHP8I comment 4056226337 -- 3 real revisions (append, then marker-only rewrite) all cosmetic, dated by createdAt (fresh) (#3269)', () => {
  const findingText =
    '**Security & Privacy**: the CLI integration fixture never exercises the unauthorized-contributor rejection path.';
  const edits = [
    {
      editedAt: '2026-09-20T07:17:38Z',
      diff: coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:57:01Z',
      diff: coderabbitFindingBody(
        findingText,
        'comment',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody(findingText, 'comment'),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'PRRT_kwDOSWpaqs6kHP8I',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PRRC_kwDOSWpaqs7xxRoh',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T12:00:11Z',
          lastEditedAt: '2026-09-20T07:17:38Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T07:17:35Z',
          updatedAt: '2026-09-20T07:17:35Z',
          lastEditedAt: null,
          body: '**Accepted** — Fixed in 28c18a9: the CLI integration fixture exercises a contributor viewer.',
        },
      ],
    },
  };
  const options = {
    isDispositionAuthor: (login: string) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  assert.equal(hasFreshDisposition(thread, options), true);
  const summary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['kurone-kito'],
      trustedMarkerLogins: ['kurone-kito'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );
  assert.equal(summary.missingThreadCount, 0);
});

test('hasFreshDisposition: PR #3160 thread PRRT_kwDOSWpaqs6kIwjk comment 4056812269 -- append then marker-only rewrite, both cosmetic, dated by createdAt (fresh) (#3269)', () => {
  const findingText =
    '**Maintainability & Code Quality**: align the PR claim-binding rule with the implementation.';
  const edits = [
    {
      editedAt: '2026-09-20T11:28:35Z',
      diff: coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commit 0cd8f9f',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T11:28:24Z',
      diff: coderabbitFindingBody(
        findingText,
        'comment',
        '✅ Addressed in commit 0cd8f9f',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T11:16:54Z',
      diff: coderabbitFindingBody(findingText, 'comment'),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'PRRT_kwDOSWpaqs6kIwjk',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PRRC_kwDOSWpaqs7xzgrt',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T11:16:54Z',
          updatedAt: '2026-09-20T12:00:35Z',
          lastEditedAt: '2026-09-20T11:28:35Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T11:28:18Z',
          updatedAt: '2026-09-20T11:28:18Z',
          lastEditedAt: null,
          body: "**Accepted** — fixed in 0cd8f9fa: idd-comment-minimization.md's claim-binding description now states the exact-one-linked-issue requirement.",
        },
      ],
    },
  };
  const options = {
    isDispositionAuthor: (login: string) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  assert.equal(hasFreshDisposition(thread, options), true);
  const summary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['kurone-kito'],
      trustedMarkerLogins: ['kurone-kito'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );
  assert.equal(summary.missingThreadCount, 0);
});

test('hasFreshDisposition: PR #3154 thread PRRT_kwDOSWpaqs6kBCfi comment 4053784487 -- real commits <sha> to <sha> append, cosmetic, dated by createdAt (fresh) (#3269)', () => {
  const findingText =
    '**Functional Correctness**: stop when manual occupancy release already ran.';
  const edits = [
    {
      editedAt: '2026-09-20T13:30:20Z',
      diff: coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commits aa13fb1 to fda04e3',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-19T16:47:36Z',
      diff: coderabbitFindingBody(
        findingText,
        'comment',
        '✅ Addressed in commits aa13fb1 to fda04e3',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-19T16:19:28Z',
      diff: coderabbitFindingBody(findingText, 'comment'),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'PRRT_kwDOSWpaqs6kBCfi',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PRRC_kwDOSWpaqs7xn9en',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-19T16:19:28Z',
          updatedAt: '2026-09-20T14:07:28Z',
          lastEditedAt: '2026-09-20T13:30:20Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T13:30:16Z',
          updatedAt: '2026-09-20T13:30:16Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed in fda04e38: the collision table now includes an explicit stop condition.',
        },
      ],
    },
  };
  const options = {
    isDispositionAuthor: (login: string) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  assert.equal(hasFreshDisposition(thread, options), true);
  const summary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['kurone-kito'],
      trustedMarkerLogins: ['kurone-kito'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );
  assert.equal(summary.missingThreadCount, 0);
});

test('disposition evidence: PR #3160 thread PRRT_kwDOSWpaqs6kHP8G -- the verified-cosmetic finding 4056226334 no longer counts as post-disposition feedback (#3269)', () => {
  // Real fixture with the courtesy reply 4056387808 OMITTED: proves the
  // finding comment alone (now dated by createdAt, well before the
  // disposition) no longer blocks this thread.
  const findingText =
    '**Maintainability & Code Quality**: distinguish recovery-hold reports from recovery evidence.';
  const edits = [
    {
      editedAt: '2026-09-20T07:17:26Z',
      diff: coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:57:07Z',
      diff: coderabbitFindingBody(
        findingText,
        'comment',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody(findingText, 'comment'),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const findingComment = {
    id: 'PRRC_kwDOSWpaqs7xxRoe',
    author: { login: 'coderabbitai' },
    createdAt: '2026-09-20T05:37:59Z',
    updatedAt: '2026-09-20T07:17:26Z',
    lastEditedAt: '2026-09-20T07:17:26Z',
    body: edits[0].diff,
    userContentEdits: { totalCount: edits.length, edits },
  };
  const dispositionComment = {
    author: { login: 'kurone-kito' },
    createdAt: '2026-09-20T07:17:22Z',
    updatedAt: '2026-09-20T07:17:22Z',
    lastEditedAt: null,
    body: '**Accepted** — Fixed in 28c18a9 and kept current in 6e2073e9: the primary docs and idd-template mirror now distinguish apply-time recovery-hold evidence.',
  };
  const options = {
    isDispositionAuthor: (login: string) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  };

  const threadWithoutCourtesyReply = {
    id: 'PRRT_kwDOSWpaqs6kHP8G',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [findingComment, dispositionComment],
    },
  };
  assert.equal(hasFreshDisposition(threadWithoutCourtesyReply, options), true);
  const summaryWithoutCourtesyReply = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [threadWithoutCourtesyReply] },
    {
      iddAgentLogins: ['kurone-kito'],
      trustedMarkerLogins: ['kurone-kito'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );
  assert.equal(summaryWithoutCourtesyReply.missingThreadCount, 0);

  // Real fixture WITH the courtesy reply: the thread still stays missing,
  // for the separate reason the issue's Background cites -- the reply's
  // own body ("thanks for the update") does not match the #2641 ack
  // template, so it is a genuinely outstanding, un-dispositioned comment
  // regardless of how the (now-cleared) finding above dates.
  const courtesyReply = {
    author: { login: 'coderabbitai' },
    createdAt: '2026-09-20T07:17:35Z',
    updatedAt: '2026-09-20T07:17:35Z',
    lastEditedAt: null,
    body: '`@kurone-kito`, thanks for the update. The documentation change addresses the distinction between JSON-only preflight holds and apply-time recovery-hold evidence.',
  };
  const threadWithCourtesyReply = {
    id: 'PRRT_kwDOSWpaqs6kHP8G',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [findingComment, dispositionComment, courtesyReply],
    },
  };
  const summaryWithCourtesyReply = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [threadWithCourtesyReply] },
    {
      iddAgentLogins: ['kurone-kito'],
      trustedMarkerLogins: ['kurone-kito'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );
  assert.equal(summaryWithCourtesyReply.missingThreadCount, 1);
  assert.equal(
    summaryWithCourtesyReply.missingThreads[0].reason,
    'missing-fresh-disposition',
  );
});

test('a thread comment with an explicit lastEditedAt: null and an updatedAt later than the disposition is dated by createdAt (fresh) (#3269)', () => {
  // Real fixture: kurone-kito/idd-skill PR #3196, CodeRabbit's courtesy
  // reply 4079698725 on thread PRRT_kwDOSWpaqs6lCQVv -- createdAt
  // 2026-09-23T06:37:41Z, an explicit `lastEditedAt: null`, and updatedAt
  // 2026-09-23T07:32:41Z (the post-merge cleanup's minimization time,
  // unrelated to any real content edit -- the issue's own Background
  // section cites this exact comment). The real thread's own disposition
  // (06:37:26Z) predates even this comment's createdAt, so a synthetic
  // slightly-later disposition (06:40:00Z) is used here to exercise the
  // "dated by createdAt is fresh" outcome this real `lastEditedAt: null`
  // shape enables.
  const thread = {
    id: 'PRRT_kwDOSWpaqs6lCQVv',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-23T06:40:00Z',
          updatedAt: '2026-09-23T06:40:00Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed in 88bf0c1d.',
        },
        {
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-23T06:37:41Z',
          updatedAt: '2026-09-23T07:32:41Z',
          lastEditedAt: null,
          body: '`@kurone-kito`, thanks for the detailed confirmation. The updated routing covers the affected exits.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    true,
  );
});

test('the same comment with lastEditedAt absent or unparseable keeps updatedAt dating (missing) (#3269)', () => {
  const dispositionComment = {
    author: { login: 'kurone-kito' },
    createdAt: '2026-09-23T06:40:00Z',
    updatedAt: '2026-09-23T06:40:00Z',
    lastEditedAt: null,
    body: '**Accepted** — fixed in 88bf0c1d.',
  };
  const baseCourtesyReply = {
    author: { login: 'coderabbitai' },
    createdAt: '2026-09-23T06:37:41Z',
    updatedAt: '2026-09-23T07:32:41Z',
    body: '`@kurone-kito`, thanks for the detailed confirmation. The updated routing covers the affected exits.',
  };
  for (const lastEditedAtCase of [undefined, 'not-a-real-timestamp']) {
    const thread = {
      id: 'PRRT_kwDOSWpaqs6lCQVv',
      isResolved: true,
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          dispositionComment,
          { ...baseCourtesyReply, lastEditedAt: lastEditedAtCase },
        ],
      },
    };
    assert.equal(
      hasFreshDisposition(thread, {
        isDispositionAuthor: (login) => login === 'kurone-kito',
        advisoryBotLogins: ['coderabbitai[bot]'],
      }),
      false,
      `lastEditedAt=${String(lastEditedAtCase)} must keep updatedAt dating`,
    );
  }
});

// --- #3269 negative tests: each reports missing-fresh-disposition -----------

test('#3269 negative: a post-disposition revision that changes the visible text dates by that revision, not createdAt (missing)', () => {
  // Precision note: this is NOT the 'unverifiable' outcome (an absent or
  // incomplete history) -- the history here is complete and every field
  // is well-formed, so resolveThreadCommentRevisionDatingOutcome reaches
  // its 'dated' outcome with a real, valid editedAt (the substantive
  // 08:00:00Z revision correctly fails the visible-text-append check).
  // The thread still blocks because that REAL dated timestamp is after
  // the disposition, exactly as it should be for a genuinely new claim.
  const edits = [
    {
      editedAt: '2026-09-20T08:00:00Z',
      diff: coderabbitFindingBody(
        'this is a completely different, substantive claim about the code',
        'comment',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody(
        '**Potential issue**: needs a null check.',
        'comment',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'thread-visible-text-change',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    false,
  );
});

test('#3269 negative: a revision with a null or deleted body is unverifiable (missing)', () => {
  const buildThread = (
    edits: {
      editedAt: string;
      diff: string | null;
      editorLogin: string;
      deletedAt: string | null;
    }[],
  ) => ({
    id: 'thread-null-or-deleted-revision',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: coderabbitFindingBody(
            '**Potential issue**: needs a null check.',
            'reply',
            '✅ Addressed in commit 28c18a9',
          ),
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed.',
        },
      ],
    },
  });
  const options = {
    isDispositionAuthor: (login: string) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  };

  // Null diff (revision body unavailable).
  assert.equal(
    hasFreshDisposition(
      buildThread([
        {
          editedAt: '2026-09-20T08:00:00Z',
          diff: null,
          editorLogin: 'coderabbitai',
          deletedAt: null,
        },
        {
          editedAt: '2026-09-20T05:37:59Z',
          diff: coderabbitFindingBody(
            '**Potential issue**: needs a null check.',
            'comment',
          ),
          editorLogin: 'coderabbitai',
          deletedAt: null,
        },
      ]),
      options,
    ),
    false,
  );

  // Deleted revision.
  assert.equal(
    hasFreshDisposition(
      buildThread([
        {
          editedAt: '2026-09-20T08:00:00Z',
          diff: coderabbitFindingBody(
            '**Potential issue**: needs a null check.',
            'reply',
            '✅ Addressed in commit 28c18a9',
          ),
          editorLogin: 'coderabbitai',
          deletedAt: '2026-09-20T08:05:00Z',
        },
        {
          editedAt: '2026-09-20T05:37:59Z',
          diff: coderabbitFindingBody(
            '**Potential issue**: needs a null check.',
            'comment',
          ),
          editorLogin: 'coderabbitai',
          deletedAt: null,
        },
      ]),
      options,
    ),
    false,
  );
});

test('#3269 negative: a history whose totalCount exceeds the fetched revisions is unverifiable (missing)', () => {
  const edits = [
    {
      editedAt: '2026-09-20T08:00:00Z',
      diff: coderabbitFindingBody(
        '**Potential issue**: needs a null check.',
        'reply',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody(
        '**Potential issue**: needs a null check.',
        'comment',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'thread-incomplete-history',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: edits[0].diff,
          // The real edit count (5) exceeds the fetched page (2 nodes) --
          // an incomplete history must fail closed, never assume the
          // un-fetched earlier revisions were also cosmetic.
          userContentEdits: { totalCount: 5, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    false,
  );
});

test('#3269 negative: a revision whose editor is not the bot dates by that revision, not createdAt (missing)', () => {
  // Precision note: same as the visible-text-change negative test above --
  // this reaches resolveThreadCommentRevisionDatingOutcome's 'dated'
  // outcome (a real, valid editedAt on the non-cosmetic revision), not
  // its 'unverifiable' outcome. The thread still blocks because that
  // real timestamp is after the disposition.
  const edits = [
    {
      editedAt: '2026-09-20T08:00:00Z',
      diff: coderabbitFindingBody(
        '**Potential issue**: needs a null check.',
        'reply',
        '✅ Addressed in commit 28c18a9',
      ),
      // A repo collaborator with edit rights, not the bot itself --
      // GitHub lets any Write-role account rewrite an existing comment's
      // body while keeping its author/id/created_at, so this must never
      // count as the bot's own cosmetic self-edit.
      editorLogin: 'a-human-collaborator',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody(
        '**Potential issue**: needs a null check.',
        'comment',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'thread-wrong-editor',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    false,
  );
});

test('#3269 negative: a failed userContentEdits fetch (no history attached) is unverifiable (missing)', () => {
  // Mirrors what the collector's own try/catch produces on a fetch
  // failure: the comment reports `lastEditedAt` as edited, but
  // `userContentEdits` is never attached at all.
  const thread = {
    id: 'thread-failed-fetch',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: coderabbitFindingBody(
            '**Potential issue**: needs a null check.',
            'reply',
            '✅ Addressed in commit 28c18a9',
          ),
          // No userContentEdits field at all.
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    false,
  );
});

test('#3269 negative: an allowlisted append on a comment by an author who is not an advisory bot is unverifiable (missing)', () => {
  const edits = [
    {
      editedAt: '2026-09-20T08:00:00Z',
      diff: coderabbitFindingBody(
        'please rename this variable',
        'comment',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'a-human-reviewer',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody('please rename this variable', 'comment'),
      editorLogin: 'a-human-reviewer',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'thread-non-bot-append',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          // Not a configured advisory bot -- an ordinary human reviewer
          // whose own self-edit happens to have exactly the allowlisted
          // append-only shape. Condition 1 requires the author to BE an
          // advisory bot, not merely "editor equals author".
          author: { login: 'a-human-reviewer' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    false,
  );
});

test('#3269 negative: a malformed editedAt on a cosmetic-looking revision is unverifiable, not silently all-cosmetic (Copilot review, PR #3430)', () => {
  // The malformed revision is chronologically OLDEST (Date.parse fails,
  // so it is not what sorts it there -- it is simply the first-authored
  // one) and its body/editor/marker exactly match the middle revision's,
  // so a cosmetic check that never validates `editedAt` on a
  // cosmetic-classified transition would let this whole history resolve
  // to 'all-cosmetic' (dated by createdAt) despite one revision's own
  // timestamp being garbage.
  const findingText = '**Potential issue**: needs a null check.';
  const edits = [
    {
      editedAt: '2026-09-20T08:00:00Z',
      diff: coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:57:00Z',
      diff: coderabbitFindingBody(
        findingText,
        'comment',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      // Malformed/garbage editedAt -- textually identical to the
      // revision above, so a check that only fires inside the
      // non-cosmetic branch would never catch this.
      editedAt: 'not-a-real-timestamp',
      diff: coderabbitFindingBody(
        findingText,
        'comment',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'thread-malformed-edited-at',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T08:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T06:00:00Z',
          updatedAt: '2026-09-20T06:00:00Z',
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    false,
  );
});

test('#3269 positive: a `[bot]`-suffixed editor login still verifies as cosmetic against a suffixless comment author (Copilot review, PR #3430)', () => {
  // Real GraphQL data always returns the bare login (no `[bot]` suffix)
  // for both `author.login` and `editor.login` on the same Bot actor
  // (verified empirically against kurone-kito/idd-skill PR #3160/#3154/
  // #3196 while authoring this issue), but the editor/author comparison
  // must still tolerate a spelling mismatch the same way every other
  // advisory-bot-identity comparison in this file already does
  // (`isConfiguredAdvisoryBotLogin`) -- this synthesizes the case where
  // one side happens to carry the suffix.
  const findingText = '**Potential issue**: needs a null check.';
  const edits = [
    {
      editedAt: '2026-09-20T08:00:00Z',
      diff: coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commit 28c18a9',
      ),
      editorLogin: 'coderabbitai[bot]',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: coderabbitFindingBody(findingText, 'comment'),
      editorLogin: 'coderabbitai[bot]',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'thread-suffix-mismatch',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'c1',
          // Suffixless author login, matching real GraphQL review-thread
          // data -- the editor entries above deliberately carry the
          // `[bot]` suffix to exercise the normalization.
          author: { login: 'coderabbitai' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T12:00:00Z',
          lastEditedAt: '2026-09-20T08:00:00Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: '2026-09-20T07:00:00Z',
          updatedAt: '2026-09-20T07:00:00Z',
          lastEditedAt: null,
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
  assert.equal(
    hasFreshDisposition(thread, {
      isDispositionAuthor: (login) => login === 'kurone-kito',
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    true,
  );
});

// ---------------------------------------------------------------------------
// #3663: same-second revision tie-break. GitHub reports `editedAt` with
// one-second resolution and the adapter returns the connection's own order
// (newest first), so two revisions sharing an `editedAt` must be ordered
// chronologically by array position (the earlier-listed one is the later
// revision) rather than keeping that newest-first order through a stable
// ascending sort. Observed 2026-09-30 on kurone-kito/idd-skill PR #3660,
// review comment 4146452802 (`PRRC_kwDOSWpaqs73JdlC`): the `Confirmed` and
// `Addressed` revisions share `15:43:28Z`, and a thread whose IDD
// `**Accepted**` reply landed at `16:15:11Z` was reported as
// `missing-fresh-disposition`. Timestamps, the real body shape (a leading
// `reply` marker, the resolution line, a trailing marker) and the returned
// order below are the real ones; the finding text is abbreviated.
// ---------------------------------------------------------------------------

const TIE_BREAK_ADVISORY_OPTIONS = {
  isDispositionAuthor: (login: string) => login === 'kurone-kito',
  advisoryBotLogins: ['coderabbitai[bot]'],
};

/** A one-comment advisory-bot thread plus one IDD `**Accepted**` reply at
 * `dispositionAt`. `edits` is passed through in the given order, and each
 * caller sets `root.body` to the newest revision's body, so the
 * fetched-body check sees a consistent history. */
function tieBreakThread(
  root: {
    createdAt: string;
    updatedAt: string;
    lastEditedAt: string;
    body: string;
  },
  edits: {
    editedAt: string;
    diff: string;
    editorLogin: string;
    deletedAt: null;
  }[],
  dispositionAt: string,
) {
  return {
    id: 'thread-3663',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PRRC_kwDOSWpaqs73JdlC',
          author: { login: 'coderabbitai' },
          ...root,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: 'kurone-kito' },
          createdAt: dispositionAt,
          updatedAt: dispositionAt,
          lastEditedAt: null,
          body: '**Accepted** — fixed.',
        },
      ],
    },
  };
}

function tieBreakEdit(editedAt: string, diff: string) {
  return { editedAt, diff, editorLogin: 'coderabbitai', deletedAt: null };
}

test('hasFreshDisposition: PR #3660 comment 4146452802 -- two revisions tied at 15:43:28Z are ordered by array position, so the marker-only rewrite follows Confirmed (#3663)', () => {
  const findingText = '**Define the four-hour action for a matching keyword.**';
  const confirmed = '✅ Confirmed as addressed by @kurone-kito';
  // In the order GraphQL returned them (newest first; the two `15:43:28Z`
  // revisions are listed Confirmed-then-Addressed, which is the true
  // reverse-chronological order: Addressed was the earlier of the two and
  // the later one replaced its resolution line).
  const edits = [
    tieBreakEdit(
      '2026-09-30T16:15:17Z',
      coderabbitFindingBody(findingText, 'reply', confirmed, 'reply'),
    ),
    tieBreakEdit(
      '2026-09-30T15:43:28Z',
      coderabbitFindingBody(findingText, 'reply', confirmed, 'comment'),
    ),
    tieBreakEdit(
      '2026-09-30T15:43:28Z',
      coderabbitFindingBody(
        findingText,
        'reply',
        '✅ Addressed in commit 7ef17bb',
        'comment',
      ),
    ),
    tieBreakEdit(
      '2026-09-30T15:43:10Z',
      coderabbitFindingBody(findingText, 'reply'),
    ),
    tieBreakEdit(
      '2026-09-30T15:38:44Z',
      coderabbitFindingBody(findingText, 'comment'),
    ),
  ];
  const root = {
    createdAt: '2026-09-30T15:38:44Z',
    updatedAt: '2026-09-30T16:15:17Z',
    lastEditedAt: '2026-09-30T16:15:17Z',
    body: edits[0].diff,
  };
  // The real IDD reply (16:15:11Z) came after the last change of substance
  // (Confirmed, 15:43:28Z) and six seconds before the marker-only rewrite.
  const fresh = tieBreakThread(root, edits, '2026-09-30T16:15:11Z');
  assert.equal(hasFreshDisposition(fresh, TIE_BREAK_ADVISORY_OPTIONS), true);
  assert.equal(
    summarizeDispositionEvidenceForGate(
      { comments: [], threads: [fresh] },
      {
        iddAgentLogins: ['kurone-kito'],
        trustedMarkerLogins: ['kurone-kito'],
        advisoryBotLogins: ['coderabbitai[bot]'],
      },
    ).missingThreadCount,
    0,
  );
  // A reply from before the last change of substance is still stale.
  assert.equal(
    hasFreshDisposition(
      tieBreakThread(root, edits, '2026-09-30T15:43:20Z'),
      TIE_BREAK_ADVISORY_OPTIONS,
    ),
    false,
  );
});

test('hasFreshDisposition: two cosmetic revisions tied at the newest editedAt are verified in array order, not unverifiable (#3663)', () => {
  const findingText = '**Potential issue**: needs a null check.';
  const resolution = '✅ Addressed in commit abcdef1';
  // Newest first: the marker-only rewrite (the body the comment reports
  // today) and the appended resolution line share the newest `editedAt`.
  const edits = [
    tieBreakEdit(
      '2026-09-30T10:05:30Z',
      coderabbitFindingBody(findingText, 'reply', resolution),
    ),
    tieBreakEdit(
      '2026-09-30T10:05:30Z',
      coderabbitFindingBody(findingText, 'comment', resolution),
    ),
    tieBreakEdit(
      '2026-09-30T10:00:00Z',
      coderabbitFindingBody(findingText, 'comment'),
    ),
  ];
  const thread = tieBreakThread(
    {
      createdAt: '2026-09-30T10:00:00Z',
      updatedAt: '2026-09-30T10:05:30Z',
      lastEditedAt: '2026-09-30T10:05:30Z',
      body: edits[0].diff,
    },
    edits,
    // Strictly between createdAt and updatedAt: an `unverifiable` fallback
    // to `updatedAt` dating reads this as stale, verified dating as fresh.
    '2026-09-30T10:05:00Z',
  );
  assert.equal(hasFreshDisposition(thread, TIE_BREAK_ADVISORY_OPTIONS), true);
});

test('hasFreshDisposition: distinct-timestamp revisions date by the newest non-cosmetic revision in any supplied order (#3663)', () => {
  const dispositionAt = '2026-09-30T10:15:00Z';
  const d0 = tieBreakEdit(
    '2026-09-30T10:00:00Z',
    coderabbitFindingBody(
      '**Potential issue**: needs a null check.',
      'comment',
    ),
  );
  // Non-cosmetic: the visible finding text changes.
  const d1 = tieBreakEdit(
    '2026-09-30T10:10:00Z',
    coderabbitFindingBody(
      '**Potential issue**: needs a range check.',
      'comment',
    ),
  );
  // Cosmetic: only the marker is rewritten from `comment` to `reply`.
  const d2 = tieBreakEdit(
    '2026-09-30T10:20:00Z',
    coderabbitFindingBody('**Potential issue**: needs a range check.', 'reply'),
  );
  const root = {
    createdAt: d0.editedAt,
    updatedAt: '2026-09-30T10:30:00Z',
    lastEditedAt: d2.editedAt,
    body: d2.diff,
  };
  // The newest non-cosmetic revision (d1) is not the newest one (d2), and
  // the disposition falls after d1 and before both d2 and `updatedAt`. The
  // explicit sort by `editedAt` must hold whatever order the history comes
  // in: newest-first (the connection's order), a fixed permutation, and
  // oldest-first. A reverse-only ordering fails the last two.
  for (const [label, edits] of [
    ['newest-first', [d2, d1, d0]],
    ['permutation [d1, d2, d0]', [d1, d2, d0]],
    ['oldest-first', [d0, d1, d2]],
  ] as const) {
    assert.equal(
      hasFreshDisposition(
        tieBreakThread(root, [...edits], dispositionAt),
        TIE_BREAK_ADVISORY_OPTIONS,
      ),
      true,
      label,
    );
  }
});

test('disposition evidence reports sole-cause false when a regular comment also blocks (#978)', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 99,
          createdAt: '2026-05-12T03:00:00Z',
          body: 'a separate unanswered reviewer note',
          author: { login: 'reviewer-b' },
        },
      ],
      threads: [
        {
          id: 'thread-ack',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T02:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.ok(summary.blockingCount >= 2);
  // The ack-only thread is still individually flagged ...
  const ackThread = summary.missingThreads.find(
    (entry) => entry.id === 'thread-ack',
  );
  assert.equal(ackThread?.ackOnlyPostDisposition, true);
  // ... but a regular comment is a separate, non-ack blocking cause.
  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, false);
});

test('disposition evidence flags an ack-only thread dispositioned via a rejection-confirmed marker (#978)', () => {
  // The thread-local disposition uses the terminal
  // `**Rejection confirmed by maintainer**` marker (recognized by
  // hasFreshDisposition on resolved threads), so the ack-only signal must
  // recognize it too — otherwise this genuine ack-only case goes unflagged.
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-rejection-confirmed',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejection confirmed by maintainer** — agreed, no change needed',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T02:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, true);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, true);
});

test('disposition evidence flags ack-only when the disposition lands after the snapshot boundary (#978)', () => {
  // The reviewer comment is post-boundary but pre-disposition (it was
  // dispositioned), so only the later advisory-bot ack is genuinely
  // post-disposition. The signal must isolate post-disposition activity and
  // still flag this as ack-only.
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-late-disposition',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T01:30:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T02:00:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T03:00:00Z',
                body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, true);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, true);
});

test('disposition evidence does not flag a thread with a post-disposition human reply (#978)', () => {
  // A bot ack AND a later human comment both post-date the disposition. The
  // human reply is genuine post-disposition feedback, so the post-disposition
  // set is not advisory-bot-ack-only and the thread stays unflagged.
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [],
      threads: [
        {
          id: 'thread-late-human',
          isResolved: true,
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T00:00:00Z',
                body: 'please reconsider this',
              },
              {
                author: { login: 'idd-bot' },
                createdAt: '2026-05-12T00:30:00Z',
                body: '**Rejected** — verified: not applicable here',
                lastEditedAt: null,
              },
              {
                author: { login: 'coderabbitai[bot]' },
                createdAt: '2026-05-12T02:00:00Z',
                body: 'Thanks for confirming.',
              },
              {
                author: { login: 'reviewer-a' },
                createdAt: '2026-05-12T02:30:00Z',
                body: 'Actually, please reopen — still a problem.',
              },
            ],
          },
        },
      ],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingThreads[0].ackOnlyPostDisposition, false);
  assert.equal(summary.soleCauseAckOnlyPostDisposition, false);
});

test('disposition evidence rejects edit-state-unresolved IDD disposition comments', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:01:00Z',
          body: 'please address this',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:30Z',
          updatedAt: '2026-05-12T00:02:00Z',
          body: '**Accepted** — updated after latest feedback',
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

test('disposition evidence does not let an explicitly edited IDD disposition clear feedback', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:01:00Z',
          body: 'please address this',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Accepted** — updated after latest feedback',
          author: { login: 'idd-bot' },
          lastEditedAt: '2026-05-12T00:02:00Z',
        },
      ],
      threads: [],
    },
    { iddAgentLogins: ['idd-bot'] },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

// #1018 — a persistent advisory non-review notice already dispositioned
// `**Rejected** — {bot} did not review HEAD …` carries that disposition forward
// across HEAD changes, so a Codex `updatedAt` bump does not re-flag it.
test('disposition evidence carries a persistent non-review notice forward across a bumped updatedAt', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          // The push re-triggered Codex, which re-stamped the same notice; its
          // updatedAt now post-dates the disposition below.
          updatedAt: '2026-05-12T03:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — chatgpt-codex-connector did not review HEAD abc1234 (usage limits); this is not a completed review',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
  assert.equal(summary.missingRegularCommentCount, 0);
});

// A re-posted CodeRabbit rate-limit summary (new createdAt, after the push) is
// carried forward by the existing non-review-notice disposition that predates it.
test('disposition evidence carries a re-posted CodeRabbit rate-limit notice forward', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — coderabbitai[bot] (CodeRabbit) did not review HEAD abc1234 (review limit reached); this is not a completed review',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
        {
          id: 2,
          createdAt: '2026-05-12T03:00:00Z',
          body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n>\n> `@kurone-kito`, we could not start this review because the limit was reached.',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
});

// #2475 — a single trusted disposition reply that names TWO different advisory
// bots in one span (against convention, but structurally valid per
// `dispositionNamesAdvisoryBot`'s own "still matches each of them" contract)
// must credit BOTH bots' notices, not just the alphabetically-first bot login.
// Regression for a reported bug where `matchTrustedAdvisoryStickyDispositions`
// shared one `consumedDispositionIndexes` set across every bot login, so the
// second bot's notice was left stranded once the shared disposition was
// consumed while matching the first (alphabetically-first) bot it processed.
test('disposition evidence credits both bots when one trusted reply names both by login', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:10Z',
          body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n>\n> `@kurone-kito`, we could not start this review because the limit was reached.',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          id: 3,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — chatgpt-codex-connector[bot] and coderabbitai[bot] did not review HEAD abc1234 (rate limited); this is not a completed review',
          author: { login: 'trusted-second-session' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      advisoryBotLogins: ['chatgpt-codex-connector[bot]', 'coderabbitai[bot]'],
      trustedMarkerLogins: ['trusted-second-session'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
  assert.equal(summary.missingRegularCommentCount, 0);
  assert.deepEqual(summary.missingRegularComments, []);
});

// #2475 — the same multi-bot-naming bug also existed in the separate #1018
// notice carry-forward loop (the ordinary IDD-agent-authored disposition
// path, more common in practice than the trusted-machine-disposition path
// above): a single IDD-agent reply naming two configured bots must carry
// both bots' notices forward, not just the alphabetically-first bot. Uses a
// CodeRabbit notice body WITHOUT the `summarize by coderabbit.ai` marker
// (only the `rate limited by coderabbit.ai` one) to avoid a separate,
// unrelated carry-forward path (`classifyRegularBotComment`'s
// summary-marker recognition) that would otherwise mask this bug.
test('disposition evidence carries both notices forward when one agent reply names both bots', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:10Z',
          body: '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n>\n> `@kurone-kito`, we could not start this review because the limit was reached.',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          id: 3,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — chatgpt-codex-connector[bot] and coderabbitai[bot] did not review HEAD abc1234 (rate limited); this is not a completed review',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]', 'coderabbitai[bot]'],
    },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
  assert.equal(summary.missingRegularCommentCount, 0);
  assert.deepEqual(summary.missingRegularComments, []);
});

// No regression: when the bot later replaces the notice with a real review of
// the current HEAD, the carry-forward does not fire and a fresh disposition is
// still required.
test('disposition evidence still requires a fresh disposition when a notice becomes a real review', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — chatgpt-codex-connector did not review HEAD abc1234 (usage limits); this is not a completed review',
          author: { login: 'idd-bot' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T03:00:00Z',
          body: 'I found a potential off-by-one in `foo.mts` at line 42 — the loop bound should be `<=` to include the final element.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

// No regression: an undispositioned non-review notice still blocks even when its
// updatedAt is bumped (the carry-forward requires a matching disposition).
test('disposition evidence still blocks an undispositioned non-review notice', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T03:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
  // #1833: no wrong-phrase `**Rejected**` reply exists at all here, so no
  // hint is attached -- confirms the hint is not a blanket default on every
  // missing notice.
  assert.equal(summary.missingRegularComments[0].hint, undefined);
});

test('#4482: only a matching completed no-find Codex summary for an older HEAD is omitted from readiness evidence', () => {
  const headSha = '1111111111111111111111111111111111111111';
  const oldSha = 'abcdef0123456789abcdef0123456789abcdef01';
  const buildSummary = (
    options: {
      stateCommit?: string;
      tableCommit?: string;
      status?: string;
      hasAnyFindings?: boolean;
      hasUnresolvedFindings?: boolean;
      stateBlock?: string;
      extraRows?: string;
    } = {},
  ) => {
    const stateCommit = options.stateCommit ?? oldSha;
    const tableCommit = options.tableCommit ?? stateCommit.slice(0, 7);
    const status = options.status ?? 'completed';
    const stateBlock =
      options.stateBlock ??
      `<!-- codex-review-state:v1 ${JSON.stringify({
        code_review: {
          commit_sha: stateCommit,
          has_any_findings: options.hasAnyFindings ?? false,
          has_unresolved_findings: options.hasUnresolvedFindings ?? false,
          status,
        },
        security_review: {
          commit_sha: null,
          has_any_findings: null,
          has_unresolved_findings: null,
          status: null,
        },
      })} -->`;
    const tableStatus =
      status === 'completed' ? '✅ **Completed**' : '❌ **Failed**';
    return (
      '<!-- codex-pull-request-review-summary -->\n' +
      stateBlock +
      '\n\n## Codex Review Summary\n\n' +
      '| Review | Status | Commit | Review trigger |\n' +
      '| --- | --- | --- | --- |\n' +
      `| 📝 **Code Review** | ${tableStatus} | ${tableCommit} | PR opened |\n` +
      (options.extraRows ?? '')
    );
  };
  const summarize = (body: string) =>
    summarizeDispositionEvidenceForGate(
      {
        comments: [
          {
            id: 4482,
            author: { login: 'chatgpt-codex-connector[bot]' },
            body,
            createdAt: '2026-10-18T07:00:00Z',
          },
        ],
        threads: [],
      },
      {
        advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
        prHeadSha: headSha,
      },
    );
  const summarizeRegular = (body: string) =>
    summarizeRegularCommentsForGate(
      [
        {
          id: 4482,
          author: { login: 'chatgpt-codex-connector[bot]' },
          body,
          createdAt: '2026-10-18T07:00:00Z',
        },
      ],
      {
        advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
        prHeadSha: headSha,
      },
    );

  // PR #4405 recorded a failed review with findings; that observed state
  // remains blocking while a clean older review can proceed without a reply.
  const clean = summarize(buildSummary());
  assert.equal(clean.route, 'proceed');
  assert.equal(clean.blockingCount, 0);
  assert.deepEqual(clean.missingRegularComments, []);
  assert.equal(summarizeRegular(buildSummary()).count, 0);

  const duplicateState = buildSummary();
  const duplicateStateBlock =
    '<!-- codex-review-state:v1 {"code_review":{"commit_sha":"' +
    oldSha +
    '","status":"completed","has_any_findings":false,"has_unresolved_findings":false}} -->';
  const duplicateObjectKeyState =
    `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${oldSha}",` +
    '"status":"completed","has_any_findings":true,' +
    '"has_any_findings":false,"has_unresolved_findings":false}} -->';
  const duplicateCodeReviewState =
    `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${oldSha}",` +
    '"status":"completed","has_any_findings":false,' +
    '"has_unresolved_findings":false},' +
    `"code_review":{"commit_sha":"${oldSha}","status":"completed",` +
    '"has_any_findings":false,"has_unresolved_findings":false}} -->';
  const blockingBodies = [
    buildSummary({
      status: 'failed',
      hasAnyFindings: true,
      hasUnresolvedFindings: true,
    }),
    buildSummary({ hasAnyFindings: true }),
    buildSummary({ stateBlock: '' }),
    buildSummary({
      stateCommit: 'bbbbbb0123456789abcdef0123456789abcdef01',
      tableCommit: 'cccccc0',
    }),
    buildSummary({
      extraRows:
        '| 🔒 **Security Review** | ✅ **Completed** | `1111111` | PR opened |\n',
    }),
    buildSummary({ stateBlock: duplicateObjectKeyState }),
    buildSummary({ stateBlock: duplicateCodeReviewState }),
    buildSummary({
      stateBlock: '<!-- codex-review-state:v1 {"code_review":} -->',
    }),
    `${duplicateState}\n${duplicateStateBlock}`,
    buildSummary().replace('| Review | Status |', '| Review | State |'),
  ];
  for (const body of blockingBodies) {
    const blocked = summarize(body);
    assert.equal(blocked.route, 'return-to-e1');
    assert.equal(blocked.missingRegularCommentCount, 1);
    assert.equal(
      blocked.missingRegularComments[0].authorLogin,
      'chatgpt-codex-connector[bot]',
    );
    const regularComments = summarizeRegular(body);
    assert.equal(regularComments.count, 1);
    assert.deepEqual(
      regularComments.items.map((comment) => comment.id),
      ['4482'],
    );
  }

  const currentHeadSummary = buildSummary({
    stateCommit: headSha,
    tableCommit: headSha.slice(0, 7),
  });
  assert.equal(summarizeRegular(currentHeadSummary).count, 1);
  assert.deepEqual(summarizeRegular(currentHeadSummary).items[0].id, '4482');
});

test('#4482: an old-summary acceptance cannot clear later unrelated feedback', () => {
  const headSha = '1111111111111111111111111111111111111111';
  const oldSha = 'abcdef0123456789abcdef0123456789abcdef01';
  const codexLogin = 'chatgpt-codex-connector[bot]';
  const oldSummary = {
    id: 4482,
    author: { login: codexLogin },
    body:
      '<!-- codex-pull-request-review-summary -->\n' +
      '<!-- codex-review-state:v1 ' +
      JSON.stringify({
        code_review: {
          commit_sha: oldSha,
          status: 'completed',
          has_any_findings: false,
          has_unresolved_findings: false,
        },
      }) +
      ' -->\n\n' +
      '## Codex Review Summary\n\n' +
      '| Review | Status | Commit | Review trigger |\n' +
      '| --- | --- | --- | --- |\n' +
      `| 📝 **Code Review** | ✅ **Completed** | ${oldSha.slice(0, 7)} | PR opened |\n`,
    createdAt: '2026-07-01T10:00:00Z',
    updatedAt: '2026-07-01T10:00:00Z',
    lastEditedAt: null,
  };
  const unrelatedFeedback = {
    id: 4483,
    author: { login: 'coderabbitai[bot]' },
    body: 'Please address this separate review finding.',
    createdAt: '2026-07-01T10:02:00Z',
    updatedAt: '2026-07-01T10:02:00Z',
    lastEditedAt: null,
  };
  const oldSummaryAcceptance = {
    id: 4484,
    author: { login: 'idd-agent' },
    body:
      `**Accepted** — ${codexLogin} summary walkthrough at HEAD ${oldSha}; ` +
      'actionable comments, if any, are dispositioned as their own review threads\n\n' +
      '<!-- idd-skill-review-reply -->',
    createdAt: '2026-07-01T10:01:00Z',
    updatedAt: '2026-07-01T10:01:00Z',
    lastEditedAt: null,
  };
  const duplicateOldSummaryAcceptance = {
    ...oldSummaryAcceptance,
    id: 4485,
    createdAt: '2026-07-01T10:03:00Z',
    updatedAt: '2026-07-01T10:03:00Z',
  };
  const comments = [
    oldSummary,
    oldSummaryAcceptance,
    unrelatedFeedback,
    duplicateOldSummaryAcceptance,
  ];
  const options = {
    iddAgentLogins: ['idd-agent'],
    trustedMarkerLogins: ['idd-agent'],
    advisoryBotLogins: [codexLogin, 'coderabbitai[bot]'],
    prHeadSha: headSha,
  };

  const dispositionEvidence = summarizeDispositionEvidenceForGate(
    { comments, threads: [] },
    options,
  );
  assert.equal(dispositionEvidence.route, 'return-to-e1');
  assert.equal(dispositionEvidence.missingRegularCommentCount, 1);
  assert.deepEqual(
    dispositionEvidence.missingRegularComments.map((comment) => comment.id),
    ['4483'],
  );

  const regularComments = summarizeRegularCommentsForGate(comments, options);
  assert.equal(regularComments.count, 1);
  assert.deepEqual(
    regularComments.items.map((comment) => comment.id),
    ['4483'],
  );
});

// #1833: a disposition reply starting with `**Rejected**` but missing the
// required `did not review HEAD` phrase passes the generic `isDispositionComment`
// check (so the general 1:1 pairing accepts it as SOME disposition), but the
// notice-specific carry-forward still rejects it. When the bot later re-triggers
// (bumping `updatedAt` past the wrong-phrase reply -- the reported real-world
// shape, kurone-kito/idd-skill#1833), the notice is stranded in `missing`
// indefinitely with no diagnostic explaining why. The `hint` field names the
// exact required phrase instead of forcing a source-dive.
test('disposition evidence hints at the required phrase when a wrong-phrase **Rejected** reply exists', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          // Re-triggered after the wrong-phrase reply below, so the general
          // 1:1 pairing can no longer consume it either.
          updatedAt: '2026-05-12T03:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:30Z',
          // Starts with `**Rejected**` (a real disposition attempt, per the
          // issue's own example) but never says "did not review HEAD".
          body: '**Rejected** — CodeRabbit rate-limited, no findings to triage.',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  // Existing pass/fail routing is unchanged -- only the diagnostic is added.
  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.reason, 'missing-disposition-evidence');
  assert.equal(summary.missingRegularCommentCount, 1);
  assert.match(
    summary.missingRegularComments[0].hint ?? '',
    /did not review HEAD/,
  );
  assert.match(
    summary.missingRegularComments[0].hint ?? '',
    /\*\*Rejected\*\*/,
  );
});

// #1833: a wrong-phrase reply posted BEFORE the notice's own original
// `createdAt` cannot be the notice's disposition attempt (nothing can reply
// to a comment before it exists), so no hint is attached even though a
// wrong-phrase reply exists somewhere in the thread.
test('disposition evidence does not hint from a wrong-phrase reply that predates the notice', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — an unrelated earlier rejection, not this notice.',
          author: { login: 'idd-bot' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T01:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.missingRegularComments[0].hint, undefined);
});

// #1833: `missingRegularComments[].hint` must validate against
// `schemas/pre-merge-readiness.schema.json` -- that schema's
// `dispositionEvidence.missingRegularComments[]` item shape is
// `additionalProperties: false`, so an unaccounted-for new field on the
// TypeScript side would be silently rejected by any schema-validating
// consumer even though `summarizeDispositionEvidenceForGate` itself is happy
// to emit it (caught by Copilot review on PR #1848 -- the schema was missed
// in the original change).
test('a hinted missingRegularComments entry validates against pre-merge-readiness.schema.json', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T03:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:30Z',
          body: '**Rejected** — CodeRabbit rate-limited, no findings to triage.',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );
  assert.ok(summary.missingRegularComments[0].hint);

  const schema = loadJson('schemas/pre-merge-readiness.schema.json') as {
    properties: {
      dispositionEvidence: {
        properties: { missingRegularComments: { items: unknown } };
      };
    };
  };
  const itemSchema =
    schema.properties.dispositionEvidence.properties.missingRegularComments
      .items;
  assert.deepEqual(validate(summary.missingRegularComments[0], itemSchema), []);
});

// No regression (multi-bot): a disposition naming one advisory bot must NOT
// carry forward another bot's still-undispositioned notice. The repo can
// configure several advisory bots at once, so an order/count-only pairing would
// let a Codex rejection suppress a real CodeRabbit missing-disposition blocker.
test('disposition evidence does not carry one bot disposition onto another bot notice', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          // CodeRabbit rate-limit notice — never dispositioned.
          body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> ## Review limit reached',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:00:01Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 3,
          createdAt: '2026-05-12T00:00:30Z',
          // Names only the Codex connector — must not carry the CodeRabbit notice.
          body: '**Rejected** — chatgpt-codex-connector did not review HEAD abc1234 (usage limits); this is not a completed review',
          author: { login: 'idd-bot' },
          lastEditedAt: null,
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]', 'chatgpt-codex-connector[bot]'],
    },
  );

  // The Codex notice carries forward on its own disposition; the undispositioned
  // CodeRabbit notice still blocks (one missing regular comment).
  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
});

test('isAdvisoryNonReviewNotice matches only machine-generated non-review notices', () => {
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews.',
    ),
    true,
  );
  // #1312: current Codex wording interposes "have been" between "usage
  // limits" and "reached" — must still classify as a non-review notice.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'Codex usage limits have been reached for code reviews. Please check ' +
        'with the admins of this repo to increase the limits by adding credits.',
    ),
    true,
  );
  // #1326: the live current wording observed on this PR's own Codex review
  // appends a second administrative sentence beyond the one #1312 quoted —
  // must still classify as a non-review notice (verified against the exact
  // text Codex posted on PR #1329 while this fix was under review).
  assert.equal(
    isAdvisoryNonReviewNotice(
      'Codex usage limits have been reached for code reviews. Please check ' +
        'with the admins of this repo to increase the limits by adding ' +
        'credits.\nCredits must be used to enable repository wide code reviews.',
    ),
    true,
  );
  assert.equal(
    isAdvisoryNonReviewNotice(
      '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> ## Review limit reached',
    ),
    true,
  );
  // A real CodeRabbit review summary must NOT be classified as a notice.
  assert.equal(
    isAdvisoryNonReviewNotice(
      '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n\n## Walkthrough\n\nThe change adds a carry-forward carve-out.',
    ),
    false,
  );
  // An ordinary reviewer comment that merely mentions usage limits must not match.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This rate limit handling looks off — please cap the retries.',
    ),
    false,
  );
  // #1312: a genuine Codex review comment that merely mentions the phrase
  // "Codex usage limits" — with no nearby reach/exceed/hit verb — must not
  // be misclassified as a non-review notice.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This PR modifies the Codex usage limits configuration file; overall LGTM.',
    ),
    false,
  );
  // #1312 (review-fix): a genuine review comment with a reach/exceed/hit
  // verb near "Codex usage limits" but no "for code reviews" nearby must
  // not match either — this is the concrete false-positive scenario a
  // verb-only anchor would have caught (flagged in PR #1319 review).
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This code exceeds the Codex usage limits configured for the repo.',
    ),
    false,
  );
  // #1326: a genuine review comment that combines all three tokens
  // (verb + "Codex usage limits" + "for code reviews") close together in
  // ordinary prose must not match, even though the token-anchored pattern
  // alone finds a candidate span — this is the concrete false positive
  // flagged in PR #1319's own review of the #1312 fix.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This code hits the Codex usage limits for code reviews configured for the repo.',
    ),
    false,
  );
  // #1326: a narrative lead-in before an otherwise-bare match (empty
  // suffix) must also not match — the suffix alone is not a sufficient
  // signal; the prefix must be checked too.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This is what happens when you hit the Codex usage limits for code reviews.',
    ),
    false,
  );
  // #1326: a real notice immediately followed by unrelated prose (not the
  // known generated trailer) must not match — a false positive could hide
  // inside a longer bot comment that happens to lead with the notice text.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews. We should ' +
        'review our approach for code reviews going forward.',
    ),
    false,
  );
  // #1326 (review-fix): the known generated trailer itself followed by
  // MORE unrelated prose must still not match — the trailer-continuation
  // pattern must anchor the entire remainder, not just find the trailer as
  // a substring somewhere within it (flagged in this PR's own Copilot
  // review: a substring-only check would let extra content hide behind a
  // recognized trailer prefix).
  assert.equal(
    isAdvisoryNonReviewNotice(
      'Codex usage limits have been reached for code reviews. Please check ' +
        'with the admins of this repo to increase the limits by adding ' +
        'credits. And by the way, I also noticed a bug in the retry logic.',
    ),
    false,
  );
  // #1326: the two-sentence live trailer followed by further unrelated
  // prose must still not match — extending the accepted closing shape to a
  // second sentence must not reopen the same substring-anchoring gap for
  // content past that second sentence either.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'Codex usage limits have been reached for code reviews. Please check ' +
        'with the admins of this repo to increase the limits by adding ' +
        'credits.\nCredits must be used to enable repository wide code ' +
        'reviews. By the way I also noticed a bug in the retry logic.',
    ),
    false,
  );
  // #1326: a human sentence that deliberately reuses the second trailer
  // sentence's own vocabulary ("repository", "credits", "reviews") must
  // still not match — the trailer pattern's fixed token order and gap
  // bounds are shape-specific, not a bag-of-words check.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This code hits the Codex usage limits for code reviews. The ' +
        'repository credits check has a bug in the retry logic for reviews.',
    ),
    false,
  );
  // #1326 (review-fix round 3): even when the full SENTENCE_1 bot phrasing
  // is present (an unlikely but possible coincidence), loosely-worded
  // content that merely reuses SENTENCE_2's individual words ("credits",
  // "repository", "review") without its distinctive "credits must be used
  // ... enable" phrase must not match — closes a gap a critique pass found
  // in an earlier version of this same fix that anchored SENTENCE_2 on
  // single generic words instead of a distinctive multi-word phrase.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'Codex usage limits have been reached for code reviews. Please check ' +
        'with the admins of this repo to increase the limits by adding ' +
        'credits. Credits are precious, track per repository, avoid ' +
        'wasting review!',
    ),
    false,
  );
  assert.equal(
    isAdvisoryNonReviewNotice(
      'Codex usage limits have been reached for code reviews. Please check ' +
        'with the admins of this repo to increase the limits by adding ' +
        'credits. credits repository reviews',
    ),
    false,
  );
  // #1326 (review-fix round 4): narrative content between the base match
  // and the trailer's core tokens must not match, even though it fits
  // within a short character budget — the lead-in before "check with the
  // admins" must be punctuation/whitespace plus the one known lead-in word
  // ("Please"), not an arbitrary-content character count (flagged by
  // Copilot on this PR's own merge-sync-triggered re-review).
  assert.equal(
    isAdvisoryNonReviewNotice(
      'This code exceeds the Codex usage limits for code reviews. We ' +
        'should check with the admins of this repo to increase the ' +
        'limits by adding credits.',
    ),
    false,
  );
  // #1326: trailing whitespace after a real notice must not defeat the
  // empty-suffix check (no regression from the added structural gate).
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews.\n\n',
    ),
    true,
  );
  // #1877: a third live trailer wording (observed on PR #1876,
  // 2026-08-05) points at the Codex usage dashboard instead of the
  // admin/credits sentence — must still classify as a non-review notice.
  // Literal text captured from
  // https://github.com/kurone-kito/idd-skill/pull/1876#issuecomment-5187108915.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews. You ' +
        'can see your limits in the [Codex usage dashboard]' +
        '(https://chatgpt.com/codex/cloud/settings/usage).',
    ),
    true,
  );
  // #1877: the same dashboard-pointer wording without markdown link syntax
  // (a plausible plain-text rendering) must also match — the markdown
  // link close is optional, not required.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews. You ' +
        'can see your limits in the Codex usage dashboard.',
    ),
    true,
  );
  // #1877: the dashboard-pointer trailer followed by further unrelated
  // prose must still not match — SENTENCE_3 anchors the entire remainder,
  // the same whole-remainder anchoring SENTENCE_1/SENTENCE_2 already
  // enforce.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews. You ' +
        'can see your limits in the [Codex usage dashboard]' +
        '(https://chatgpt.com/codex/cloud/settings/usage). By the way I ' +
        'also noticed a bug in the retry logic.',
    ),
    false,
  );
  // #1877: a narrative lead-in before "you can see your limits" must not
  // match either — mirrors the existing SENTENCE_1 narrative-lead-in
  // guard; the lead-in before the trailer's core tokens must stay
  // punctuation/whitespace plus the one known "Please" word, never
  // arbitrary narrative content.
  assert.equal(
    isAdvisoryNonReviewNotice(
      'You have reached your Codex usage limits for code reviews. We ' +
        'think you can see your limits in the Codex usage dashboard.',
    ),
    false,
  );
  assert.equal(isAdvisoryNonReviewNotice(''), false);
  assert.equal(isAdvisoryNonReviewNotice(null), false);
});

test('isNonReviewNoticeDisposition matches only a rejected non-review-notice reply', () => {
  assert.equal(
    isNonReviewNoticeDisposition({
      body: '**Rejected** — CodeRabbit did not review HEAD abc1234 (review limit reached); this is not a completed review',
    }),
    true,
  );
  // An ordinary rejection of reviewer feedback is not a non-review-notice reply.
  assert.equal(
    isNonReviewNoticeDisposition({
      body: '**Rejected** — verified: the flagged path is already covered by a test',
    }),
    false,
  );
  // An acceptance is never a non-review-notice disposition.
  assert.equal(
    isNonReviewNoticeDisposition({
      body: '**Accepted** — the bot did not review HEAD, noting for context',
    }),
    false,
  );
  assert.equal(isNonReviewNoticeDisposition({ body: null }), false);
});

test('deriveIddAgentLogins keeps prior trusted operational actors but not generic maintainer comments', () => {
  assert.deepEqual(
    deriveIddAgentLogins({
      viewerLogin: 'current-agent',
      iddAgentLogins: ['explicit-agent'],
      trustedMarkerLogins: ['current-agent', 'prior-agent', 'maintainer'],
      operationalComments: [
        {
          author: { login: 'prior-agent' },
          body: '<!-- review-baseline: github-copilot-cli claim-123 abcdefabcdefabcdefabcdefabcdefabcdefabcd -->\n\n_github-copilot-cli: critique baseline — IDD automation marker. Do not edit._',
          lastEditedAt: null,
        },
        {
          author: { login: 'maintainer' },
          body: 'Please double-check the merge gate before landing this.',
        },
      ],
    }),
    ['current-agent', 'explicit-agent', 'prior-agent'],
  );
});

// #3159: zero-accepted-path-a-gate is posted by the acting IDD session the
// same way review-watermark/review-baseline are, so its trusted author must
// be derived as an IDD agent login too.
test('deriveIddAgentLogins recognizes a trusted zero-accepted-path-a-gate marker author', () => {
  const sha = 'e'.repeat(40);
  assert.deepEqual(
    deriveIddAgentLogins({
      viewerLogin: 'current-agent',
      trustedMarkerLogins: ['current-agent', 'prior-agent'],
      operationalComments: [
        {
          author: { login: 'prior-agent' },
          body: `<!-- zero-accepted-path-a-gate: prior-agent claim-123 a ${sha} -->\n\n_prior-agent: Zero-Accepted-PATH-A gate state — IDD automation marker. Do not edit._`,
          lastEditedAt: null,
        },
      ],
    }),
    ['current-agent', 'prior-agent'],
  );
});

test('deriveIddAgentLogins excludes trusted forced-handoff marker authors', () => {
  const forcedHandoffBody = [
    '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"maintainer","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
    '',
    'Forced handoff approved by maintainer. I verified that the current',
    'owning session or agent is unavailable. This transfers ownership away',
    'from claim `claim-20260512T090000Z-337-old` on branch `issue/337-feat-protocol-add-auditable-forced`.',
    'If the prior session resumes, it must stop immediately and must not',
    'push, comment, resolve review state, or merge until a maintainer',
    'reassigns ownership.',
  ].join('\n');

  assert.deepEqual(
    deriveIddAgentLogins({
      viewerLogin: 'current-agent',
      trustedMarkerLogins: ['current-agent', 'maintainer'],
      operationalComments: [
        {
          author: { login: 'maintainer' },
          body: forcedHandoffBody,
          lastEditedAt: null,
        },
      ],
    }),
    ['current-agent'],
  );
});

test('deriveIddAgentLogins rejects edited or unknown operational markers', () => {
  const body =
    '<!-- review-watermark: prior-agent claim-123 abcdefabcdefabcdefabcdefabcdefabcdefabcd none 3 none -->';
  assert.deepEqual(
    deriveIddAgentLogins({
      trustedMarkerLogins: ['prior-agent'],
      operationalComments: [
        {
          author: { login: 'prior-agent' },
          body,
          lastEditedAt: '2026-05-12T01:00:00Z',
        },
        {
          author: { login: 'prior-agent' },
          body,
        },
      ],
    }),
    [],
  );
});

test('summarizeClaimValidation follows trusted forced-handoff transitions', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
        '',
        'Forced handoff approved by kurone-kito. I verified that the current',
        'owning session or agent is unavailable. This transfers ownership away',
        'from claim `claim-20260512T090000Z-337-old` on branch `issue/337-feat-protocol-add-auditable-forced`.',
        'If the prior session resumes, it must stop immediately and must not',
        'push, comment, resolve review state, or merge until a maintainer',
        'reassigns ownership.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'kurone-kito' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: [
      'github-copilot-cli-old',
      'github-copilot-cli-new',
      'kurone-kito',
    ],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedClaimId: 'claim-20260512T110000Z-337-new',
    expectedAgentId: 'github-copilot-cli-new',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T110000Z-337-new');
  assert.equal(summary.activeClaim.agentId, 'github-copilot-cli-new');
});

test('summarizeClaimValidation ignores an edited trusted release marker', () => {
  const claimEvent = {
    body: '<!-- claimed-by: agent-a claim-1 supersedes: none 2026-05-10T00:00:00Z branch: issue/1-task -->\n\n_agent-a: issue claim - IDD automation marker. Do not edit._',
    createdAt: '2026-05-10T00:00:00Z',
    author: { login: 'kurone-kito' },
    lastEditedAt: null,
  };
  const editedRelease = {
    body: '<!-- unclaimed-by: agent-a claim-1 2026-05-10T00:01:00Z -->\n\n_agent-a: issue claim released - IDD automation marker. Do not edit._',
    createdAt: '2026-05-10T00:01:00Z',
    author: { login: 'kurone-kito' },
    lastEditedAt: '2026-05-10T00:05:00Z',
  };

  const summary = summarizeClaimValidation([claimEvent, editedRelease], {
    trustedMarkerLogins: ['kurone-kito'],
    expectedClaimId: 'claim-1',
    expectedAgentId: 'agent-a',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-1');
});

test('summarizeClaimValidation rejects forced handoff from unauthorized approver', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"trusted-relay[bot]","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
        '',
        'Forced handoff approved by trusted-relay[bot]. I verified that the current',
        'owning session or agent is unavailable. This transfers ownership away',
        'from claim `claim-20260512T090000Z-337-old` on branch `issue/337-feat-protocol-add-auditable-forced`.',
        'If the prior session resumes, it must stop immediately and must not',
        'push, comment, resolve review state, or merge until a maintainer',
        'reassigns ownership.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'trusted-relay[bot]' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: ['github-copilot-cli-old', 'trusted-relay[bot]'],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedClaimId: 'claim-20260512T090000Z-337-old',
    expectedAgentId: 'github-copilot-cli-old',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T090000Z-337-old');
  assert.equal(summary.activeClaim.agentId, 'github-copilot-cli-old');
});

test('summarizeClaimValidation ignores forced handoff when policy is disabled', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
        '',
        'Forced handoff approved by kurone-kito.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'kurone-kito' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: ['github-copilot-cli-old', 'kurone-kito'],
    forcedHandoffEnabled: false,
    expectedClaimId: 'claim-20260512T090000Z-337-old',
    expectedAgentId: 'github-copilot-cli-old',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T090000Z-337-old');
});

test('summarizeClaimValidation does not trust all authors when trusted marker set is empty', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: [],
    expectedClaimId: 'claim-20260512T090000Z-337-old',
    expectedAgentId: 'github-copilot-cli-old',
  });

  assert.equal(summary.activeClaimPresent, false);
  assert.equal(summary.claimLost, true);
  assert.equal(summary.reason, 'missing-active-claim');
});

// #1528: the F2/F3 merge-time write-gate's activation-nonce collision
// check, mirroring evaluateResumeClaimRouting's own activation-nonce
// coverage in tests/resume-claim-routing.test.mts (same shared
// findActivationNonceWinner primitive, same #1522 marker format).
test('summarizeClaimValidation: matching nonce keeps match (no collision)', () => {
  const claimEvents = [
    {
      body: '<!-- claimed-by: copilot claim-abc supersedes: none 2026-05-12T09:00:00Z branch: issue/1-task -->',
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'maintainer' },
    },
    {
      body: '<!-- activation-nonce: copilot claim-abc nonce-mine 2026-05-12T09:00:05Z -->',
      createdAt: '2026-05-12T09:00:05Z',
      author: { login: 'maintainer' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: ['maintainer'],
    expectedClaimId: 'claim-abc',
    expectedAgentId: 'copilot',
    expectedNonce: 'nonce-mine',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
});

test('summarizeClaimValidation: mismatched nonce routes to the contested/stop path', () => {
  const claimEvents = [
    {
      body: '<!-- claimed-by: copilot claim-abc supersedes: none 2026-05-12T09:00:00Z branch: issue/1-task -->',
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'maintainer' },
    },
    {
      body: '<!-- activation-nonce: copilot claim-abc nonce-aaa 2026-05-12T09:00:05Z -->',
      createdAt: '2026-05-12T09:00:05Z',
      author: { login: 'maintainer' },
    },
    {
      body: '<!-- activation-nonce: copilot claim-abc nonce-zzz 2026-05-12T09:00:07Z -->',
      createdAt: '2026-05-12T09:00:07Z',
      author: { login: 'maintainer' },
    },
  ];

  // "nonce-aaa" sorts first ASCII and wins; the displaced session's own
  // recorded nonce ("nonce-zzz") loses, the same second-activation
  // collision resume-claim-routing.mts already catches at claim time.
  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: ['maintainer'],
    expectedClaimId: 'claim-abc',
    expectedAgentId: 'copilot',
    expectedNonce: 'nonce-zzz',
  });

  assert.equal(summary.claimLost, true);
  assert.equal(summary.reason, 'activation-nonce-mismatch');
  assert.equal(summary.matchesExpectedClaim, false);
});

test('summarizeClaimValidation: no activation-nonce marker skips the comparison (AC3 backward compatibility)', () => {
  const claimEvents = [
    {
      body: '<!-- claimed-by: copilot claim-abc supersedes: none 2026-05-12T09:00:00Z branch: issue/1-task -->',
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'maintainer' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: ['maintainer'],
    expectedClaimId: 'claim-abc',
    expectedAgentId: 'copilot',
    expectedNonce: 'nonce-mine',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
});

test('summarizeClaimValidation: omitting expectedNonce opts out of the comparison entirely', () => {
  const claimEvents = [
    {
      body: '<!-- claimed-by: copilot claim-abc supersedes: none 2026-05-12T09:00:00Z branch: issue/1-task -->',
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'maintainer' },
    },
    {
      body: '<!-- activation-nonce: copilot claim-abc nonce-aaa 2026-05-12T09:00:05Z -->',
      createdAt: '2026-05-12T09:00:05Z',
      author: { login: 'maintainer' },
    },
    {
      body: '<!-- activation-nonce: copilot claim-abc nonce-zzz 2026-05-12T09:00:07Z -->',
      createdAt: '2026-05-12T09:00:07Z',
      author: { login: 'maintainer' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: ['maintainer'],
    expectedClaimId: 'claim-abc',
    expectedAgentId: 'copilot',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
});

test('summarizeClaimValidation requires linked-pr match for issue-plus-pr handoff', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","linked-pr":"359","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-plus-pr"} -->',
        '',
        'Forced handoff approved by kurone-kito.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'kurone-kito' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: [
      'github-copilot-cli-old',
      'github-copilot-cli-new',
      'kurone-kito',
    ],
    forcedHandoffEnabled: true,
    expectedLinkedPrs: ['#1000', 'https://github.com/octo/repo/pull/1000'],
    expectedClaimId: 'claim-20260512T090000Z-337-old',
    expectedAgentId: 'github-copilot-cli-old',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T090000Z-337-old');
  assert.equal(summary.activeClaim.agentId, 'github-copilot-cli-old');
});

test('summarizeClaimValidation accepts issue-plus-pr handoff with matching linked-pr', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","linked-pr":"359","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-plus-pr"} -->',
        '',
        'Forced handoff approved by kurone-kito.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'kurone-kito' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: [
      'github-copilot-cli-old',
      'github-copilot-cli-new',
      'kurone-kito',
    ],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedLinkedPrs: [
      '#359',
      'https://github.com/kurone-kito/idd-skill/pull/359',
    ],
    expectedClaimId: 'claim-20260512T110000Z-337-new',
    expectedAgentId: 'github-copilot-cli-new',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T110000Z-337-new');
  assert.equal(summary.activeClaim.agentId, 'github-copilot-cli-new');
});

test('summarizeClaimValidation normalizes linked-pr URL variants for matching', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","linked-pr":"http://github.com/kurone-kito/idd-skill/pull/359/","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-plus-pr"} -->',
        '',
        'Forced handoff approved by kurone-kito.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'kurone-kito' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: [
      'github-copilot-cli-old',
      'github-copilot-cli-new',
      'kurone-kito',
    ],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedLinkedPrs: [
      '#359',
      'https://github.com/kurone-kito/idd-skill/pull/359',
    ],
    expectedClaimId: 'claim-20260512T110000Z-337-new',
    expectedAgentId: 'github-copilot-cli-new',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T110000Z-337-new');
  assert.equal(summary.activeClaim.agentId, 'github-copilot-cli-new');
});

test('summarizeClaimValidation rejects issue-only handoff for PR-scoped checks', () => {
  const claimEvents = [
    {
      body: [
        '<!-- claimed-by: github-copilot-cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat-protocol-add-auditable-forced -->',
        '',
        '_github-copilot-cli-old: issue claim - IDD automation marker. Do not edit._',
      ].join('\n'),
      createdAt: '2026-05-12T09:00:00Z',
      author: { login: 'github-copilot-cli-old' },
    },
    {
      body: [
        '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-only"} -->',
        '',
        'Forced handoff approved by kurone-kito.',
      ].join('\n'),
      createdAt: '2026-05-12T11:00:05Z',
      author: { login: 'kurone-kito' },
    },
  ];

  const summary = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins: [
      'github-copilot-cli-old',
      'github-copilot-cli-new',
      'kurone-kito',
    ],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedLinkedPrs: [
      '359',
      '#359',
      'https://github.com/kurone-kito/idd-skill/pull/359',
    ],
    expectedClaimId: 'claim-20260512T090000Z-337-old',
    expectedAgentId: 'github-copilot-cli-old',
  });

  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T090000Z-337-old');
  assert.equal(summary.activeClaim.agentId, 'github-copilot-cli-old');
});

test('advisory wait summary keeps F2 and F3 outcomes distinct when Copilot is no longer pending', () => {
  const summary = buildAdvisoryWaitSummary(
    {
      prHeadSha: 'a'.repeat(40),
      reviews: [
        {
          author: { login: 'copilot-pull-request-reviewer' },
          submittedAt: '2026-05-12T00:00:00Z',
          commitId: 'b'.repeat(40),
        },
      ],
      requestedReviewers: [],
      timelineEvents: [],
      comments: [],
    },
    {
      now: '2026-05-12T00:10:00Z',
      trustedMarkerLogins: ['idd-bot'],
    },
  );

  assert.equal(summary.outcome, 'REQUEST_NEEDED');
  assert.equal(summary.f3Outcome, 'SATISFIED');
});

test('advisory wait outcome: a Copilot error review on HEAD does not win the AW1 LAST_COPILOT_COMMIT == PR_HEAD_SHA short-circuit (#3015)', () => {
  // Observed live on PR #3013: `advisory-wait-state` reported `outcome:
  // SATISFIED` with `lastCopilotCommit` equal to HEAD off exactly this
  // review shape -- the review's own `commit_id` matches current HEAD, but
  // the body is Copilot's "encountered an error" template, not a genuine
  // completed review.
  const headSha = 'a'.repeat(40);
  const summary = buildAdvisoryWaitSummary(
    {
      prHeadSha: headSha,
      reviews: [
        {
          author: { login: 'copilot-pull-request-reviewer' },
          submittedAt: '2026-05-12T00:00:00Z',
          commitId: headSha,
          body: COPILOT_ERROR_REVIEW_BODY,
        },
      ],
      requestedReviewers: [],
      timelineEvents: [],
      comments: [],
    },
    {
      now: '2026-05-12T00:10:00Z',
      trustedMarkerLogins: ['idd-bot'],
    },
  );

  assert.equal(summary.lastCopilotCommit, '');
  assert.notEqual(summary.outcome, 'SATISFIED');
  assert.equal(summary.outcome, 'REQUEST_NEEDED');
  // `f3Outcome` (the field F3, the merge gate, actually reads --
  // `evaluateAdvisoryWaitF3Outcome`'s own doc comment) is `SATISFIED` here
  // for a REASON UNRELATED to this fix: with no timeline/requested-reviewer
  // evidence at all, `copilotPending` is `false`, and F3's own pre-existing,
  // documented rule is "Copilot no longer pending -> satisfied" regardless
  // of itemCount/error-review classification -- true even for a PR Copilot
  // was never asked to review. The companion test below covers the more
  // realistic incident shape (Copilot WAS requested for this HEAD) where
  // this fix's `f3Outcome` protection actually matters.
  assert.equal(summary.f3Outcome, 'SATISFIED');
});

test('advisory wait outcome: a Copilot error review on HEAD does not satisfy F3 either, when Copilot was genuinely still requested for this HEAD (#3015)', () => {
  // More realistic than the all-empty-evidence fixture above: Copilot was
  // actually requested for the current HEAD (a `review_requested` timeline
  // event following that HEAD's own `committed` event, matching how PR
  // #3013's incident almost certainly looked), then errored out instead of
  // completing a real review. Without this fix, `lastCopilotCommit` would
  // equal `prHeadSha` off the error review alone and BOTH `outcome` and
  // `f3Outcome` (the field F3, the merge gate, reads) would report
  // `SATISFIED` -- the exact false positive that let PR #3013 merge.
  const headSha = 'a'.repeat(40);
  const summary = buildAdvisoryWaitSummary(
    {
      prHeadSha: headSha,
      reviews: [
        {
          author: { login: 'copilot-pull-request-reviewer' },
          submittedAt: '2026-05-12T00:00:00Z',
          commitId: headSha,
          body: COPILOT_ERROR_REVIEW_BODY,
        },
      ],
      requestedReviewers: [],
      timelineEvents: [
        { event: 'committed', sha: headSha },
        {
          event: 'review_requested',
          requested_reviewer: { login: 'copilot-pull-request-reviewer' },
        },
      ],
      comments: [],
    },
    {
      now: '2026-05-12T00:10:00Z',
      trustedMarkerLogins: ['idd-bot'],
    },
  );

  assert.equal(summary.lastCopilotCommit, '');
  assert.equal(summary.copilotPending, true);
  assert.equal(summary.copilotPendingCoversHead, true);
  assert.notEqual(summary.outcome, 'SATISFIED');
  assert.notEqual(summary.f3Outcome, 'SATISFIED');
  assert.equal(summary.outcome, 'RECOVERY_NEEDED');
  assert.equal(summary.f3Outcome, 'RECOVERY_NEEDED');
});

function makeWaiverComment(fields: Record<string, string>) {
  const {
    agentId = 'a',
    claimId = 'c',
    headSha = 'a'.repeat(40),
    checkSelector = 'CodeRabbit',
    reason = 'rate-limit',
    expiresAt = '2099-01-01T00:00:00Z',
  } = fields;
  const enc = (s: string) => encodeURIComponent(s);
  return `<!-- idd-external-check-waiver: ${agentId} ${claimId} ${headSha} check:${enc(checkSelector)} reason:${enc(reason)} expires:${expiresAt} -->\n\n_${agentId}: external check waiver for IDD F phase on \`${checkSelector}\`_`;
}

// kurone-kito/idd-skill#3250: the consume-time authority check always runs
// (resolving an empty `authorityPolicy` to the schema default
// `owners-and-maintainers-only`), so a test whose own point is a DIFFERENT
// classification dimension (head/claim/expiry/selector/mode) needs an
// authorized resolver spread in to keep reaching `valid` the way it did
// before this check existed. Every fixture author below is 'kurone-kito'
// or 'owner'; this resolver ignores the login and always reports admin.
const ADMIN_AUTHORITY = {
  authorityPolicy: 'owners-and-maintainers-only',
  resolveAuthority: () => ({ outcome: 'found' as const, roleName: 'admin' }),
};

test('summarizeExternalCheckWaivers: empty comments returns all-empty evidence', () => {
  const result = summarizeExternalCheckWaivers([], {
    prHeadSha: 'a'.repeat(40),
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.deepEqual(result, {
    valid: [],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    insufficientAuthority: [],
    malformed: [],
    notConfigured: [],
    modeDisabled: [],
    edited: [],
  });
});

test('summarizeExternalCheckWaivers: valid waiver is placed in valid bucket', () => {
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].checkSelector, 'CodeRabbit');
  assert.equal(result.valid[0].authorLogin, 'kurone-kito');
});

// --- #3246: edited waiver comments are never trust evidence ----------------

test('summarizeExternalCheckWaivers: an otherwise-valid waiver with a non-null lastEditedAt lands in edited, not valid', () => {
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: '2026-05-17T00:10:00Z',
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.edited.length, 1);
  assert.equal(result.edited[0].checkSelector, 'CodeRabbit');
  assert.equal(result.edited[0].authorLogin, 'kurone-kito');
  assert.equal(result.edited[0].editState, 'edited');
});

test('summarizeExternalCheckWaivers: a waiver with an absent lastEditedAt lands in edited with editState unknown', () => {
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  // No lastEditedAt/last_edited_at at all -- the caller never resolved edit
  // state for this comment, which must fail closed, never default to
  // "unedited".
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.edited.length, 1);
  assert.equal(result.edited[0].editState, 'unknown');
});

test('summarizeExternalCheckWaivers: a waiver with lastEditedAt null (never edited) stays valid, even when updatedAt moved past createdAt (minimizeComment shape)', () => {
  // kurone-kito/idd-skill#3173: GitHub's minimizeComment advances
  // updated_at without touching lastEditedAt -- a hide-on-supersede sweep
  // must never look like a body edit.
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    updatedAt: '2026-05-17T05:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.edited.length, 0);
});

test('summarizeExternalCheckWaivers: excludes a self-referential-bootstrap-auto marker from generic evidence by default (Codex review, PR #2895)', () => {
  // If an adopter's own trustedMarkerLogins happens to include
  // github-actions[bot] (a plausible choice unrelated to this feature),
  // an otherwise-fully-valid self-referential-bootstrap-auto marker must
  // never be treated as an ORDINARY valid waiver here -- that would let
  // it satisfy the deadline/terminal-gated waiver escape hatch, or any
  // F2/F3 consumer's own generic waiver check, without ever running the
  // run-id/event-type/HEAD/repository/changed-file verification the
  // dedicated, isolated auto-waiver evidence call in
  // advisory-convergence.mts performs.
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({
    claimId: 'claim-123',
    headSha: head,
    checkSelector: 'idd-advisory-convergence',
    reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
  });
  const comment = {
    body,
    author: { login: 'github-actions[bot]' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['github-actions[bot]'],
    now: '2026-05-17T00:00:00Z',
  });
  // Excluded from EVERY bucket, not merely absent from valid -- the
  // reason itself disqualifies it before any other classification runs.
  assert.deepEqual(result, {
    valid: [],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    insufficientAuthority: [],
    malformed: [],
    notConfigured: [],
    modeDisabled: [],
    edited: [],
  });
});

test('summarizeExternalCheckWaivers: allowSelfReferentialBootstrapAuto opts a caller back into classifying it (Codex review, PR #2895)', () => {
  // Proves the exclusion above is genuinely opt-in, not a blanket ban --
  // advisory-convergence.mts's own dedicated auto-waiver evidence call is
  // the one authorized caller that sets this.
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({
    claimId: 'claim-123',
    headSha: head,
    checkSelector: 'idd-advisory-convergence',
    reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
  });
  const comment = {
    body,
    author: { login: 'github-actions[bot]' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['github-actions[bot]'],
    now: '2026-05-17T00:00:00Z',
    allowSelfReferentialBootstrapAuto: true,
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].checkSelector, 'idd-advisory-convergence');
  assert.equal(result.valid[0].reason, SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON);
});

test('summarizeExternalCheckWaivers: an odd-cased marker is still recognized', () => {
  const head = 'b'.repeat(40);
  // Uppercase the marker token only; parseExternalCheckWaiverComment is
  // case-insensitive, so the prefilter must not skip it.
  const body = makeWaiverComment({
    claimId: 'claim-123',
    headSha: head,
  }).replace(
    '<!-- idd-external-check-waiver:',
    '<!-- IDD-EXTERNAL-CHECK-WAIVER:',
  );
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
    },
  );
  assert.equal(result.valid.length, 1);
  assert.equal(result.malformed.length, 0);
});

test('summarizeExternalCheckWaivers: a prose mention of the marker name is ignored', () => {
  const comment = {
    body: 'We should document the idd-external-check-waiver flow for maintainers.',
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: 'b'.repeat(40),
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  // Not a marker at the start of the body — must not be counted as malformed.
  assert.equal(result.malformed.length, 0);
  assert.equal(result.valid.length, 0);
});

test('summarizeExternalCheckWaivers: expired waiver goes to expired bucket', () => {
  const head = 'c'.repeat(40);
  const body = makeWaiverComment({
    headSha: head,
    claimId: 'claim-123',
    expiresAt: '2020-01-01T00:00:00Z',
  });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.expired.length, 1);
  assert.equal(result.valid.length, 0);
});

test('summarizeExternalCheckWaivers: wrong head SHA goes to wrongHead bucket', () => {
  const body = makeWaiverComment({
    headSha: 'a'.repeat(40),
    claimId: 'claim-123',
  });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: 'b'.repeat(40),
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.wrongHead.length, 1);
});

test('summarizeExternalCheckWaivers: wrong claim ID goes to wrongClaim bucket', () => {
  const head = 'd'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-wrong' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.wrongClaim.length, 1);
});

test('summarizeExternalCheckWaivers: unauthorized actor goes to unauthorized bucket', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-123' });
  const comment = {
    body,
    author: { login: 'unknown-actor' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.unauthorized.length, 1);
});

test('summarizeExternalCheckWaivers: malformed waiver comment goes to malformed bucket', () => {
  const comment = {
    body: '<!-- idd-external-check-waiver: bad-format -->',
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: 'a'.repeat(40),
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.malformed.length, 1);
});

// --- kurone-kito/idd-skill#3250: consume-time authority check --------------

test('summarizeExternalCheckWaivers: a trusted-set-listed Write-only collaborator lands in insufficientAuthority, not valid, and never covers a required check (default owners-and-maintainers-only policy)', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'write-collaborator' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    // Admitted to the trusted set only via collaborator-marker trust
    // (mirrors `pre-merge-readiness.mts`'s own trustedMarkerLogins
    // composition when `markerTrust.allowCollaboratorMarkers` is on).
    trustedMarkerLogins: ['write-collaborator'],
    now: '2026-05-17T00:00:00Z',
    waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    mode: 'maintainer-authorized',
    authorityPolicy: 'owners-and-maintainers-only',
    resolveAuthority: () => ({ outcome: 'found', roleName: 'write' }),
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.insufficientAuthority.length, 1);
  assert.equal(
    result.insufficientAuthority[0].authorLogin,
    'write-collaborator',
  );
  assert.equal(result.insufficientAuthority[0].checkSelector, 'CodeRabbit');
  assert.equal(result.insufficientAuthority[0].authority, 'write');

  const requiredChecks = summarizeRequiredChecks(
    [
      {
        name: 'CodeRabbit',
        state: 'FAILURE',
        completedAt: '2026-05-17T00:05:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    {
      waivers: result,
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    },
  );
  assert.equal(requiredChecks.checks[0].coveredByWaiver, undefined);
});

test('summarizeExternalCheckWaivers: the same Write-only fixture is valid under authorityPolicy all-write-permission-actors', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'write-collaborator' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['write-collaborator'],
    now: '2026-05-17T00:00:00Z',
    waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    mode: 'maintainer-authorized',
    authorityPolicy: 'all-write-permission-actors',
    resolveAuthority: () => ({ outcome: 'found', roleName: 'write' }),
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.insufficientAuthority.length, 0);
});

test('summarizeExternalCheckWaivers: a permission-lookup error lands in insufficientAuthority with authority "unknown"', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
    waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    mode: 'maintainer-authorized',
    authorityPolicy: 'owners-and-maintainers-only',
    resolveAuthority: () => ({ outcome: 'error' }),
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.insufficientAuthority.length, 1);
  assert.equal(result.insufficientAuthority[0].authority, 'unknown');
});

test('summarizeExternalCheckWaivers: no resolveAuthority supplied at all (authorityPolicy still resolves to the schema default) fails every waiver closed to insufficientAuthority with authority "unknown"', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
    waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    mode: 'maintainer-authorized',
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.insufficientAuthority.length, 1);
  assert.equal(result.insufficientAuthority[0].authority, 'unknown');
});

test('summarizeExternalCheckWaivers: a maintain collaborator, an admin collaborator, and a repository owner listed in trustedMarkerActors all stay valid under the default policy', () => {
  const head = 'a'.repeat(40);
  const cases: { login: string; roleName: string }[] = [
    { login: 'maintain-collaborator', roleName: 'maintain' },
    { login: 'admin-collaborator', roleName: 'admin' },
    { login: 'kurone-kito', roleName: 'admin' }, // repository owner
  ];
  for (const { login, roleName } of cases) {
    const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
    const comment = {
      body,
      author: { login },
      createdAt: '2026-05-17T00:00:00Z',
      lastEditedAt: null,
    };
    const result = summarizeExternalCheckWaivers([comment], {
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: [login],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
      mode: 'maintainer-authorized',
      authorityPolicy: 'owners-and-maintainers-only',
      resolveAuthority: () => ({ outcome: 'found', roleName }),
    });
    assert.equal(
      result.valid.length,
      1,
      `${login} (${roleName}) must stay valid`,
    );
    assert.equal(result.insufficientAuthority.length, 0);
  }
});

test('summarizeExternalCheckWaivers: the #2657 self-referential-bootstrap-auto marker is exempt from the authority check even with no resolver supplied', () => {
  const head = 'b'.repeat(40);
  const body = makeWaiverComment({
    claimId: 'claim-123',
    headSha: head,
    checkSelector: 'idd-advisory-convergence',
    reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
  });
  const comment = {
    body,
    author: { login: 'github-actions[bot]' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['github-actions[bot]'],
    now: '2026-05-17T00:00:00Z',
    mode: 'maintainer-authorized',
    allowSelfReferentialBootstrapAuto: true,
    // Deliberately no authorityPolicy/resolveAuthority -- the exemption
    // must hold regardless.
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.insufficientAuthority.length, 0);
});

test('summarizeRequiredChecks: waiver covers failing required check', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'CodeRabbit',
        reason: 'rate-limit',
        expiresAt: '2099-01-01T00:00:00Z',
        createdAt: '2026-05-16T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
  };
  const result = summarizeRequiredChecks(
    [
      {
        name: 'CodeRabbit',
        state: 'PENDING',
        completedAt: '2026-05-17T00:00:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    { waivers },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

test('summarizeRequiredChecks: a check with no live run at all is never covered by waiver, even a valid one (#2034 fail-closed)', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'CodeRabbit',
        reason: 'rate-limit',
        expiresAt: '2099-01-01T00:00:00Z',
        createdAt: '2026-05-16T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
  };
  const result = summarizeRequiredChecks(
    [{ name: 'CodeRabbit', state: 'PENDING', completedAt: '' }],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    { waivers },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

// #2353: `treatAsCoveredByWaiver` covers a check through a mechanism OTHER
// than a matched `waivers.valid` entry (a provider-outage declaration) --
// with no waiver entry at all, and deliberately bypassing
// `excludeFromWaiverCoverage`'s own veto, since that callback's purpose
// (withholding coverage a matched waiver entry would otherwise grant) does
// not apply to this independent positive path.
test('summarizeRequiredChecks: treatAsCoveredByWaiver covers a failing required check with zero waiver entries', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-17T00:00:00Z',
        completedAt: '2026-05-17T00:03:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

test('summarizeRequiredChecks: treatAsCoveredByWaiver bypasses excludeFromWaiverCoverage for the same check name', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-17T00:00:00Z',
        completedAt: '2026-05-17T00:03:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      excludeFromWaiverCoverage: () => true, // vetoes every check, as advisory-convergence.mts's own callback does when not genuinely covered
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

test('summarizeRequiredChecks: treatAsCoveredByWaiver has nothing to cover on an already-passing check', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'SUCCESS',
        startedAt: '2026-05-17T00:00:00Z',
        completedAt: '2026-05-17T00:03:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.equal(result.status, 'success');
});

test('summarizeRequiredChecks: omitted treatAsCoveredByWaiver never covers anything (unchanged pre-#2353 behavior)', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-17T00:00:00Z',
        completedAt: '2026-05-17T00:03:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {},
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

// Codex review (PR #2370): `resolveAdvisoryConvergenceOutageRelief` (the
// CLI-layer function that fetches/resolves the declaration for
// pre-merge-readiness.mts) is not exported and does live `gh api` calls,
// so it is pinned by source text -- same "pin the call site" spirit as
// advisory-convergence.test.mts's #1810/#1906/#2137/#2353 tests. Without
// this gate, an adopter that leaves `ciGate.externalCheckWaivers.mode` at
// its `disabled` default but configures the waivable selector and posts a
// declaration would relieve here while `computeAdvisoryConvergenceVerdict`
// -- gated on the SAME check -- still rejects it, disagreeing with the CI
// check's own verdict for the same pull request and HEAD.
test('resolveAdvisoryConvergenceOutageRelief requires ciGate.externalCheckWaivers.mode to be maintainer-authorized (#2353, Codex review on PR #2370)', () => {
  const source = readFileSync(
    new URL('../src/scripts/pre-merge-readiness.mts', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /function resolveAdvisoryConvergenceOutageRelief\([\s\S]*?if \(policy\.ciGate\.externalCheckWaivers\.mode !== 'maintainer-authorized'\) \{\s*\n\s*return notRelieved;\s*\n\s*\}/,
  );
});

// Copilot + Codex review (PR #2370): `treatAsCoveredByWaiver` returning
// `true` must never cover a check whose live run has not actually
// completed (QUEUED/IN_PROGRESS/PENDING with an empty/unparseable
// `completedAt`) -- the same #2034 fail-closed live-run requirement the
// direct-waiver path already enforces via `hasFreshWaiverCoverage`.
// Reporting `success` here while GitHub's own required-check state is
// still pending would recreate the exact "ready but merge blocked"
// failure mode #2021 fixed.
test('summarizeRequiredChecks: treatAsCoveredByWaiver never covers a check with no live run at all, even when it returns true', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'PENDING',
        startedAt: '',
        completedAt: '',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

// Copilot + Codex + CodeRabbit review (PR #2370, round 5): GitHub's
// non-nullable `DateTime` scalar reports the `0001-01-01T00:00:00Z`
// zero-value sentinel for a `completedAt` that hasn't happened yet
// (`normalizeStatusCheckRollupEntry` supplies it for a still-running
// CheckRun) -- and `isValidIsoTimestamp` alone accepts that value as a
// technically-well-formed, merely very-old timestamp. Before this fix,
// that meant `completedAtMs !== null` did NOT actually reject an
// in-progress run: an IN_PROGRESS check with a genuine, fresh `startedAt`
// would pass every gate and report `coveredByWaiver: true` while GitHub's
// own required check had not even finished running.
test('summarizeRequiredChecks: treatAsCoveredByWaiver never covers a still-running check even with a fresh startedAt (zero-value completedAt sentinel)', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'IN_PROGRESS',
        startedAt: '2026-05-12T00:25:00Z', // fresh, after the cutoff below
        completedAt: '0001-01-01T00:00:00Z', // GitHub's not-yet-completed sentinel
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
      treatAsCoveredByWaiverSince: () => '2026-05-12T00:00:00Z',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

// Same sentinel gap, mirrored for `startedAt`: a not-yet-started (QUEUED)
// run's `startedAt` also reports the zero-value sentinel, which must not
// be accepted as a genuine "observed the declaration" moment either.
test('summarizeRequiredChecks: treatAsCoveredByWaiver never covers a not-yet-started check (zero-value startedAt sentinel)', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'QUEUED',
        startedAt: '0001-01-01T00:00:00Z', // GitHub's not-yet-started sentinel
        completedAt: '0001-01-01T00:00:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

// Codex review (PR #2370): a run whose live `completedAt` is parseable but
// whose `startedAt` is not (an inconsistent/malformed entry) must also be
// withheld -- the same fail-closed posture `completedAtMs !== null` already
// enforces, mirrored for `startedAtMs`.
test('summarizeRequiredChecks: treatAsCoveredByWaiver never covers a check with a parseable completedAt but no parseable startedAt', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '',
        completedAt: '2026-05-17T00:03:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

// Codex review (PR #2370, follow-up finding after the first fix round): a
// live run existing (completedAt parseable) is not enough -- it must ALSO
// have completed AT OR AFTER the moment `treatAsCoveredByWaiverSince`
// names. A failed run that completed BEFORE an outage declaration's own
// window opened was never actually rerun during the declared outage;
// treating it covered would report `success` while GitHub's own
// required-check state still shows the stale failure.
test('summarizeRequiredChecks: treatAsCoveredByWaiverSince withholds coverage from a run that completed before the cutoff', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-10T23:57:00Z', // before the declaration opened
        completedAt: '2026-05-11T00:00:00Z', // before the declaration opened
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
      treatAsCoveredByWaiverSince: () => '2026-05-12T00:00:00Z',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

test('summarizeRequiredChecks: treatAsCoveredByWaiverSince covers a run that started at or after the cutoff', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-12T00:25:00Z', // after the declaration opened
        completedAt: '2026-05-12T00:30:00Z', // after the declaration opened
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
      treatAsCoveredByWaiverSince: () => '2026-05-12T00:00:00Z',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

// Codex review (PR #2370, second follow-up finding, round 4): the
// freshness cutoff must anchor on `startedAt`, not `completedAt`. A run
// that BEGAN evaluating state before the declaration's own window opened
// never observed it, even though this particular run happens to finish
// (and post `completedAt`) a few minutes after the cutoff passes -- its
// verdict was already decided using stale, pre-declaration state by then.
test('summarizeRequiredChecks: treatAsCoveredByWaiverSince withholds coverage from a run that started before the cutoff but completed after it', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-11T23:58:00Z', // started before the declaration opened
        completedAt: '2026-05-12T00:05:00Z', // finished after the declaration opened
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
      treatAsCoveredByWaiverSince: () => '2026-05-12T00:00:00Z',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

test('summarizeRequiredChecks: omitted treatAsCoveredByWaiverSince applies no cutoff (unchanged pre-fix behavior)', () => {
  const result = summarizeRequiredChecks(
    [
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        startedAt: '2026-05-10T23:57:00Z',
        completedAt: '2026-05-11T00:00:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['idd-advisory-convergence'] } },
    {
      treatAsCoveredByWaiver: (name) => name === 'idd-advisory-convergence',
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

test('summarizeRequiredChecks: waiver does not affect already-passing check', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'lint',
        reason: 'test',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
  };
  const result = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS', completedAt: '2026-05-17T00:00:00Z' }],
    [],
    { required_status_checks: { contexts: ['lint'] } },
    { waivers },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.equal(result.status, 'success');
});

test('summarizeExternalCheckWaivers: multiple valid waivers for different checks both land in valid bucket', () => {
  const head = 'b'.repeat(40);
  const comment1 = {
    body: makeWaiverComment({
      headSha: head,
      claimId: 'claim-123',
      checkSelector: 'CodeRabbit',
    }),
    user: { login: 'owner' },
    created_at: '2026-05-17T10:00:00Z',
    lastEditedAt: null,
  };
  const comment2 = {
    body: makeWaiverComment({
      headSha: head,
      claimId: 'claim-123',
      checkSelector: 'Copilot*',
    }),
    user: { login: 'owner' },
    created_at: '2026-05-17T10:01:00Z',
    lastEditedAt: null,
  };

  const result = summarizeExternalCheckWaivers([comment1, comment2], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['owner'],
    now: '2026-05-17T12:00:00Z',
  });

  assert.equal(result.valid.length, 2);
  assert.equal(result.expired.length, 0);
  assert.ok(result.valid.some((w) => w.checkSelector === 'CodeRabbit'));
  assert.ok(result.valid.some((w) => w.checkSelector === 'Copilot*'));
});

test('summarizeExternalCheckWaivers: suspicious marker-shaped comment from untrusted actor never becomes valid', () => {
  const head = 'c'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-123' });
  const comment = {
    body,
    user: { login: 'untrusted-actor' },
    created_at: '2026-05-17T10:00:00Z',
    lastEditedAt: null,
  };

  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['trusted-only'],
    now: '2026-05-17T12:00:00Z',
  });

  assert.equal(result.valid.length, 0);
  assert.equal(result.unauthorized.length, 1);
  assert.equal(result.unauthorized[0].authorLogin, 'untrusted-actor');
});

test('summarizeExternalCheckWaivers: mixed valid, expired, and wrongClaim in separate buckets', () => {
  const head = 'd'.repeat(40);
  const validBody = makeWaiverComment({
    headSha: head,
    claimId: 'claim-123',
    checkSelector: 'CodeRabbit',
  });
  const expiredBody = makeWaiverComment({
    headSha: head,
    claimId: 'claim-123',
    checkSelector: 'lint',
    expiresAt: '2020-01-01T00:00:00Z',
  });
  const wrongClaimBody = makeWaiverComment({
    headSha: head,
    claimId: 'claim-other',
    checkSelector: 'Analyze',
  });
  const comments = [
    {
      body: validBody,
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-17T00:00:00Z',
      lastEditedAt: null,
    },
    {
      body: expiredBody,
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-17T00:01:00Z',
      lastEditedAt: null,
    },
    {
      body: wrongClaimBody,
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-17T00:02:00Z',
      lastEditedAt: null,
    },
  ];
  const result = summarizeExternalCheckWaivers(comments, {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:10:00Z',
  });
  assert.equal(result.valid.length, 1, 'only one valid waiver');
  assert.equal(result.expired.length, 1, 'one expired waiver');
  assert.equal(result.wrongClaim.length, 1, 'one wrong-claim waiver');
});

test('summarizeExternalCheckWaivers: an empty active claim fails closed to wrongClaim', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-123' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  // No active claim resolves at the gate (`activeClaimId === ''`); the
  // otherwise-matching waiver must be rejected, not pass unbound.
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: '',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0, 'unbound waiver must not be valid');
  assert.equal(result.wrongClaim.length, 1);
});

// --- #1905: claimless waiver (claim-id "none") sentinel ---------------------

test('summarizeExternalCheckWaivers: claim-id "none" on an unclaimed PR is valid (claimless-accept)', () => {
  const head = 'f'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'none' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  // No active claim resolves at the gate -- the literal `none` sentinel
  // explicitly declares this a claimless waiver, satisfying the
  // claim-binding check only because the gate independently confirms no
  // claim exists.
  const result = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: '',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
    loopMembership: 'out-of-loop-claimless',
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.wrongClaim.length, 0);
});

test('summarizeExternalCheckWaivers: "NONE"/"None" (any case) on an unclaimed PR is valid', () => {
  const head = 'f'.repeat(40);
  for (const sentinel of ['NONE', 'None', 'nOnE']) {
    const body = makeWaiverComment({ headSha: head, claimId: sentinel });
    const comment = {
      body,
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-17T00:00:00Z',
      lastEditedAt: null,
    };
    const result = summarizeExternalCheckWaivers([comment], {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: '',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      loopMembership: 'out-of-loop-claimless',
    });
    assert.equal(result.valid.length, 1, `sentinel ${sentinel} must validate`);
  }
});

test('summarizeExternalCheckWaivers: claim-id "none" on an in-loop PR with no active claim is wrongClaim (kurone-kito/idd-skill#3330)', () => {
  const head = 'f'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'none' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const omitted = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: '',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(omitted.valid.length, 0);
  assert.equal(omitted.wrongClaim.length, 1);
  const syntheticNone = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'none',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
    loopMembership: 'in-loop',
  });
  assert.equal(syntheticNone.valid.length, 0);
  assert.equal(syntheticNone.wrongClaim.length, 1);
  const claimless = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'none',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
    loopMembership: 'out-of-loop-claimless',
  });
  assert.equal(claimless.valid.length, 1);
  assert.equal(claimless.wrongClaim.length, 0);
});

test('summarizeExternalCheckWaivers: a non-none, non-matching claim id on an unclaimed PR still fails to wrongClaim (regression #1077, claimless-reject-wrong-sentinel)', () => {
  const head = 'f'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-123' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: '',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0, 'unbound waiver must not be valid');
  assert.equal(result.wrongClaim.length, 1);
});

test('summarizeExternalCheckWaivers: claim-id "none" on a claimed PR is rejected to wrongClaim (claimed-PR-rejects-none)', () => {
  const head = 'f'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'none' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  // A real claim resolves at the gate -- the `none` sentinel only applies
  // when the gate independently confirms no claim exists, so it must never
  // route around a genuine claim mismatch.
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0, 'none must not bind to a real claim');
  assert.equal(result.wrongClaim.length, 1);
});

test('summarizeExternalCheckWaivers: a none-sentinel waiver still fails on a claimed PR whose supersedes is also none (#2080)', () => {
  // Fresh claim: activeClaim.supersedes is the literal 'none' sentinel.
  // Treating that as a bindable predecessor would make every claimless
  // waiver validate on every freshly claimed PR.
  const head = 'f'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'none' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    activeClaimSupersedes: 'none',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.wrongClaim.length, 1);
});

test('summarizeExternalCheckWaivers: a waiver bound to the immediate supersedes predecessor stays valid after takeover (#2080)', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-A' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-B',
    activeClaimSupersedes: 'claim-A',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.wrongClaim.length, 0);
});

test('summarizeExternalCheckWaivers: a two-hop-old claim id stays in wrongClaim (#2080)', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-A' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-C',
    activeClaimSupersedes: 'claim-B',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0);
  assert.equal(result.wrongClaim.length, 1);
});

test('summarizeExternalCheckWaivers: an empty head SHA fails closed to wrongHead', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({ headSha: head, claimId: 'claim-123' });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  // No head SHA is known at the gate; the waiver cannot be bound to the
  // current PR HEAD and must be rejected.
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: '',
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:00:00Z',
  });
  assert.equal(result.valid.length, 0, 'unbound waiver must not be valid');
  assert.equal(result.wrongHead.length, 1);
});

test('summarizeExternalCheckWaivers: a window longer than maxValidity is rejected as expired', () => {
  const head = 'a'.repeat(40);
  // 48h validity window (created → expires), still in the future vs `now` so
  // the ordinary already-expired check passes and the new window check fires.
  const body = makeWaiverComment({
    headSha: head,
    claimId: 'claim-123',
    expiresAt: '2026-05-19T00:00:00Z',
  });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const opts = {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T01:00:00Z',
  };
  // Off by default: the window check does not fire, so the waiver is valid.
  assert.equal(
    summarizeExternalCheckWaivers([comment], opts).valid.length,
    1,
    'window check stays off when maxValidity is omitted',
  );
  // On: the 48h window exceeds PT24H, so the same waiver is now rejected.
  const gated = summarizeExternalCheckWaivers([comment], {
    ...opts,
    maxValidity: 'PT24H',
  });
  assert.equal(gated.valid.length, 0, 'over-long window must not be valid');
  assert.equal(gated.expired.length, 1);
});

test('summarizeExternalCheckWaivers: a window within maxValidity stays valid', () => {
  const head = 'a'.repeat(40);
  // 12h window, under the PT24H policy ceiling.
  const body = makeWaiverComment({
    headSha: head,
    claimId: 'claim-123',
    expiresAt: '2026-05-17T12:00:00Z',
  });
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-17T00:00:00Z',
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    ...ADMIN_AUTHORITY,
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T01:00:00Z',
    maxValidity: 'PT24H',
  });
  assert.equal(result.valid.length, 1);
  assert.equal(result.expired.length, 0);
});

test('summarizeExternalCheckWaivers: an unknown creation time fails closed to expired when maxValidity is set', () => {
  const head = 'a'.repeat(40);
  const body = makeWaiverComment({
    headSha: head,
    claimId: 'claim-123',
    expiresAt: '2026-05-19T00:00:00Z',
  });
  // No created_at / createdAt on the comment → parsed.createdAt resolves to
  // 'none', so the window cannot be measured and the gate fails closed.
  const comment = {
    body,
    author: { login: 'kurone-kito' },
    lastEditedAt: null,
  };
  const result = summarizeExternalCheckWaivers([comment], {
    prHeadSha: head,
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T01:00:00Z',
    maxValidity: 'PT24H',
  });
  assert.equal(
    result.valid.length,
    0,
    'unknown creation time must not be valid',
  );
  assert.equal(result.expired.length, 1);
});

test('summarizeExternalCheckWaivers: non-waiver comments are skipped without error', () => {
  const comments = [
    {
      body: 'This is a regular PR comment',
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-17T00:00:00Z',
      lastEditedAt: null,
    },
    {
      body:
        '<!-- review-watermark: claude-code c ' +
        'a'.repeat(40) +
        ' 2026-05-17T00:00:00Z 1 none -->',
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-17T00:01:00Z',
      lastEditedAt: null,
    },
  ];
  const result = summarizeExternalCheckWaivers(comments, {
    prHeadSha: 'a'.repeat(40),
    activeClaimId: 'claim-123',
    trustedMarkerLogins: ['kurone-kito'],
    now: '2026-05-17T00:10:00Z',
  });
  assert.deepEqual(result, {
    valid: [],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    insufficientAuthority: [],
    malformed: [],
    notConfigured: [],
    modeDisabled: [],
    edited: [],
  });
});

test('summarizeRequiredChecks: waiver with glob selector covers matching failing check', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'Code*',
        reason: 'test',
        expiresAt: '2099-01-01T00:00:00Z',
        createdAt: '2026-05-16T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
  };
  const result = summarizeRequiredChecks(
    [
      { name: 'CodeQL', state: 'FAILURE', completedAt: '2026-05-17T00:00:00Z' },
      { name: 'lint', state: 'FAILURE', completedAt: '2026-05-17T00:00:00Z' },
    ],
    [],
    { required_status_checks: { contexts: ['CodeQL', 'lint'] } },
    { waivers },
  );
  const codeQL = result.checks.find((c) => c.name === 'CodeQL');
  const lint = result.checks.find((c) => c.name === 'lint');
  assert.equal(codeQL?.coveredByWaiver, true, 'CodeQL matched by Code* glob');
  assert.ok(lint);
  assert.equal(
    lint.coveredByWaiver,
    undefined,
    'lint not matched by Code* glob',
  );
});

test('summarizeExternalCheckWaivers: validity-passing waiver for a non-waivable check goes to notConfigured', () => {
  const head = 'e'.repeat(40);
  // The waiver names "CodeRabbit" but the policy only declares "deploy/prod"
  // waivable, so it is reported but must not count as valid.
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'deploy/prod', matchMode: 'exact' }],
    },
  );
  assert.equal(result.valid.length, 0);
  assert.equal(result.notConfigured.length, 1);
  assert.equal(result.notConfigured[0].checkSelector, 'CodeRabbit');
  assert.equal(result.notConfigured[0].authorLogin, 'kurone-kito');
});

test('summarizeExternalCheckWaivers: an otherwise-valid, configured-waivable waiver goes to modeDisabled when mode is not maintainer-authorized (#2046)', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
      mode: 'disabled',
    },
  );
  assert.equal(result.valid.length, 0);
  assert.equal(result.notConfigured.length, 0);
  assert.equal(result.modeDisabled.length, 1);
  assert.equal(result.modeDisabled[0].checkSelector, 'CodeRabbit');
  assert.equal(result.modeDisabled[0].authorLogin, 'kurone-kito');
});

test('summarizeExternalCheckWaivers: an empty mode leaves the mode gate off (legacy behavior for unmigrated callers)', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    },
  );
  assert.equal(result.valid.length, 1);
  assert.equal(result.modeDisabled.length, 0);
});

test('summarizeExternalCheckWaivers: waiver naming a configured-waivable check stays valid', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    },
  );
  assert.equal(result.valid.length, 1);
  assert.equal(result.notConfigured.length, 0);
});

test('summarizeExternalCheckWaivers: a glob waivable selector admits a matching waiver', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'Code*', matchMode: 'glob' }],
    },
  );
  assert.equal(result.valid.length, 1);
  assert.equal(result.notConfigured.length, 0);
});

test('summarizeExternalCheckWaivers: omitting waivableSelectors keeps the legacy no-gate path', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
    },
  );
  assert.equal(result.valid.length, 1);
  assert.equal(result.notConfigured.length, 0);
});

test('summarizeExternalCheckWaivers: an empty waivable list waives nothing', () => {
  const head = 'e'.repeat(40);
  const body = makeWaiverComment({ claimId: 'claim-123', headSha: head });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [],
    },
  );
  assert.equal(result.valid.length, 0);
  assert.equal(result.notConfigured.length, 1);
});

test('summarizeRequiredChecks: a configured-waivable check still folds in', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'CodeRabbit',
        reason: 'rate-limit',
        expiresAt: '2099-01-01T00:00:00Z',
        createdAt: '2026-05-16T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
    notConfigured: [],
  };
  const result = summarizeRequiredChecks(
    [
      {
        name: 'CodeRabbit',
        state: 'FAILURE',
        completedAt: '2026-05-17T00:00:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    {
      waivers,
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

test('summarizeRequiredChecks: a waived but non-waivable check is not covered', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'CodeRabbit',
        reason: 'rate-limit',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
    notConfigured: [],
  };
  const result = summarizeRequiredChecks(
    [{ name: 'CodeRabbit', state: 'FAILURE', completedAt: '' }],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    {
      waivers,
      waivableSelectors: [{ selector: 'deploy/prod', matchMode: 'exact' }],
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

test('summarizeRequiredChecks: an empty waivable list covers nothing', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'CodeRabbit',
        reason: 'rate-limit',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
    notConfigured: [],
  };
  const result = summarizeRequiredChecks(
    [{ name: 'CodeRabbit', state: 'FAILURE', completedAt: '' }],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    { waivers, waivableSelectors: [] },
  );
  assert.equal(result.checks[0].coveredByWaiver, undefined);
  assert.notEqual(result.status, 'success');
});

test('summarizeExternalCheckWaivers: a glob waiver selector overlaps an exact waivable surface', () => {
  const head = 'f'.repeat(40);
  // A glob waiver "Code*" against an exact waivable "CodeRabbit" must stay
  // valid: planExternalCheckWaiver creates such globs, so misbucketing them as
  // notConfigured would silently drop a legitimate waiver.
  const body = makeWaiverComment({
    claimId: 'claim-123',
    headSha: head,
    checkSelector: 'Code*',
  });
  const result = summarizeExternalCheckWaivers(
    [
      {
        body,
        author: { login: 'kurone-kito' },
        createdAt: '2026-05-17T00:00:00Z',
        lastEditedAt: null,
      },
    ],
    {
      ...ADMIN_AUTHORITY,
      prHeadSha: head,
      activeClaimId: 'claim-123',
      trustedMarkerLogins: ['kurone-kito'],
      now: '2026-05-17T00:00:00Z',
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    },
  );
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].checkSelector, 'Code*');
  assert.equal(result.notConfigured.length, 0);
});

test('summarizeRequiredChecks: a glob waiver folds in an exact-configured-waivable check', () => {
  const waivers = {
    valid: [
      {
        authorLogin: 'kurone-kito',
        checkSelector: 'Code*',
        reason: 'rate-limit',
        expiresAt: '2099-01-01T00:00:00Z',
        createdAt: '2026-05-16T00:00:00Z',
      },
    ],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    malformed: [],
    notConfigured: [],
  };
  const result = summarizeRequiredChecks(
    [
      {
        name: 'CodeRabbit',
        state: 'FAILURE',
        completedAt: '2026-05-17T00:00:00Z',
      },
    ],
    [],
    { required_status_checks: { contexts: ['CodeRabbit'] } },
    {
      waivers,
      waivableSelectors: [{ selector: 'CodeRabbit', matchMode: 'exact' }],
    },
  );
  assert.equal(result.checks[0].coveredByWaiver, true);
  assert.equal(result.status, 'success');
});

test('buildPreMergeReadinessSummary: waiverEvidence always present and validates against schema', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, fixture.options);
  assert.ok(
    Object.hasOwn(summary, 'waiverEvidence'),
    'waiverEvidence must be present',
  );
  const waiverEvidence = summary.waiverEvidence as Record<string, unknown>;
  assert.ok(Array.isArray(waiverEvidence.valid));
  assert.ok(Array.isArray(waiverEvidence.expired));
  assert.ok(Array.isArray(waiverEvidence.wrongHead));
  assert.ok(Array.isArray(waiverEvidence.wrongClaim));
  assert.ok(Array.isArray(waiverEvidence.unauthorized));
  assert.ok(Array.isArray(waiverEvidence.malformed));
  assert.ok(Array.isArray(waiverEvidence.notConfigured));
  assert.deepEqual(validate(summary, readinessSchema), []);
});

test('waiverEvidence with wrong-shape valid item fails schema validation', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, fixture.options);
  const bad = JSON.parse(JSON.stringify(summary));
  bad.waiverEvidence.valid = [{ wrong: 'shape', missing: 'required fields' }];
  assert.ok(
    validate(bad, readinessSchema).length > 0,
    'invalid waiverEvidence.valid shape must fail schema',
  );
});

test('waiverEvidence.expired/wrongClaim items validate with the actual runtime shape (kurone-kito/idd-skill#2911, Codex review, PR #2915, P1): pins reason/runId/createdAt against schema drift', () => {
  // kurone-kito/idd-skill#2911 originally added `reason`/`runId` (and
  // later `createdAt`) to `ExternalCheckWaiverEvidence`'s `expired`/
  // `wrongClaim` item shape -- populated for EVERY marker that lands in
  // those buckets, not only self-referential ones, so this is reachable
  // through the ordinary, always-emitted `waiverEvidence` field (unlike
  // `autoWaiverEvidence`, deliberately never emitted -- see that
  // decision's own doc comment in protocol-helpers.mts). The schema's
  // own `additionalProperties: false` on these item shapes previously
  // drifted out of sync with a runtime field addition once already
  // (`createdAt` shipped in the runtime type without a matching schema
  // update) -- this test constructs the actual runtime item shape
  // directly, rather than relying on any one evidence-routing scenario
  // to happen to produce a non-empty bucket, so it stays a reliable
  // regression guard regardless of which code path is exercised.
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, fixture.options);
  const withExpiredItem = JSON.parse(JSON.stringify(summary));
  withExpiredItem.waiverEvidence.expired = [
    {
      authorLogin: 'some-bot[bot]',
      checkSelector: 'CodeRabbit',
      expiresAt: '2026-05-11T23:30:00Z',
      reason: 'maintainer-authorized',
      runId: '',
      createdAt: '2026-05-11T23:10:00Z',
    },
  ];
  assert.deepEqual(validate(withExpiredItem, readinessSchema), []);
  const withWrongClaimItem = JSON.parse(JSON.stringify(summary));
  withWrongClaimItem.waiverEvidence.wrongClaim = [
    {
      authorLogin: 'some-bot[bot]',
      checkSelector: 'CodeRabbit',
      waiverClaimId: 'claim-999',
      reason: 'maintainer-authorized',
      runId: '',
      createdAt: '2026-05-11T23:10:00Z',
      expiresAt: '2026-05-11T23:30:00Z',
    },
  ];
  assert.deepEqual(validate(withWrongClaimItem, readinessSchema), []);
});

// ---------------------------------------------------------------------------
// resolveActiveClaimForWriteGate (#1058): the write-side merge-gate revalidator
// must recognize an operator-approved forced-handoff successor's claim while
// failing closed on unauthorized/forged markers exactly as Resume routing does.
// ---------------------------------------------------------------------------

const WG_OLD_CLAIM =
  '<!-- claimed-by: cli-old claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat -->';

function wgClaimEvent() {
  return {
    body: [WG_OLD_CLAIM, '', '_cli-old: issue claim - IDD marker._'].join('\n'),
    createdAt: '2026-05-12T09:00:00Z',
    author: { login: 'cli-old' },
  };
}

function wgHandoffEvent(
  overrides: {
    contextScope?: string;
    linkedPr?: string;
    forcedBy?: string;
    author?: string;
    oldClaimId?: string;
    branch?: string;
    createdAt?: string;
    timestamp?: string;
  } = {},
) {
  const payload: Record<string, string> = {
    'old-agent-id': 'cli-old',
    'old-claim-id': overrides.oldClaimId ?? 'claim-20260512T090000Z-337-old',
    'new-agent-id': 'cli-new',
    'new-claim-id': 'claim-20260512T110000Z-337-new',
    branch: overrides.branch ?? 'issue/337-feat',
    'forced-by': overrides.forcedBy ?? 'kurone-kito',
    reason: 'operator-approved-recovery',
    timestamp: overrides.timestamp ?? '2026-05-12T11:00:00Z',
    'context-scope': overrides.contextScope ?? 'issue-only',
  };
  if (overrides.linkedPr) {
    payload['linked-pr'] = overrides.linkedPr;
  }
  return {
    body: [
      `<!-- forced-handoff: ${JSON.stringify(payload)} -->`,
      '',
      `Forced handoff approved by ${overrides.forcedBy ?? 'kurone-kito'}.`,
    ].join('\n'),
    createdAt: overrides.createdAt ?? '2026-05-12T11:00:05Z',
    author: { login: overrides.author ?? overrides.forcedBy ?? 'kurone-kito' },
  };
}

const wgTrusted = (login: string): boolean =>
  ['cli-old', 'cli-new', 'kurone-kito', 'attacker'].includes(login);

test('resolveActiveClaimForWriteGate recognizes an authorized issue-only handoff', () => {
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent()],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: null,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T110000Z-337-new');
  assert.equal(active?.agentId, 'cli-new');
});

test('resolveActiveClaimForWriteGate keeps the original on an unauthorized approver', () => {
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent({ forcedBy: 'attacker' })],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: null,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
  assert.equal(active?.agentId, 'cli-old');
});

test('resolveActiveClaimForWriteGate keeps the original on a self-signed handoff', () => {
  // Author (cli-old) does not match forced-by (kurone-kito): the strict
  // requireAuthorMatchesForcedBy default rejects this self-attested handoff.
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent({ author: 'cli-old' })],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: null,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('resolveActiveClaimForWriteGate keeps the original when mode is disabled', () => {
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent()],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: false,
      expectedLinkedPrs: null,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('resolveActiveClaimForWriteGate is inert on an old-claim-id mismatch', () => {
  const active = resolveActiveClaimForWriteGate(
    [
      wgClaimEvent(),
      wgHandoffEvent({ oldClaimId: 'claim-does-not-match-active' }),
    ],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: null,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('resolveActiveClaimForWriteGate is inert on a branch mismatch', () => {
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent({ branch: 'issue/999-other' })],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: null,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('resolveActiveClaimForWriteGate defaults isAuthorizedForcedHandoff to fail closed', () => {
  // No isAuthorizedForcedHandoff supplied → allowlist ∅ → every handoff is
  // treated as unauthorized, so the original claim stays active.
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent()],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: null,
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('resolveActiveClaimForWriteGate resolves a plain claim like a bare predicate call', () => {
  const events = [wgClaimEvent()];
  const writeGate = resolveActiveClaimForWriteGate(events, {
    isTrustedAuthor: wgTrusted,
    staleAgeMs: DEFAULT_STALE_AGE_MS,
  });
  // A non-FH repo (no handoff marker) must resolve identically to the bare
  // resolveActiveClaim(events, predicate) path.
  assert.equal(writeGate?.claimId, 'claim-20260512T090000Z-337-old');
  assert.equal(writeGate?.agentId, 'cli-old');
});

test('Part B: PR-backed claim accepts an issue-only handoff that predates the PR', () => {
  // Handoff createdAt 2026-05-12T11:00:05Z is strictly before the PR first
  // commit at 2026-05-12T12:00:00Z → accepted even though it is issue-only.
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent()],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: ['#359'],
      prFirstCommitAt: '2026-05-12T12:00:00Z',
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T110000Z-337-new');
});

test('Part B: PR-backed claim rejects an issue-only handoff at/after the PR first commit', () => {
  // Handoff createdAt 2026-05-12T11:00:05Z is NOT before the PR first commit
  // at 2026-05-12T10:00:00Z → rejected; the original claim stays active.
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent()],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: ['#359'],
      prFirstCommitAt: '2026-05-12T10:00:00Z',
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('Part B: PR-backed claim rejects an issue-only handoff with no prFirstCommitAt', () => {
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgHandoffEvent()],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: ['#359'],
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('Part B: PR-backed claim accepts an issue-plus-pr handoff with a matching linked-pr', () => {
  const active = resolveActiveClaimForWriteGate(
    [
      wgClaimEvent(),
      wgHandoffEvent({ contextScope: 'issue-plus-pr', linkedPr: '359' }),
    ],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: ['#359'],
      // prFirstCommitAt before the handoff: proves issue-plus-pr is honored
      // by the linked-pr match, not by the predates-PR rule.
      prFirstCommitAt: '2026-05-12T10:00:00Z',
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T110000Z-337-new');
});

test('Part B: PR-backed claim rejects an issue-plus-pr handoff with a mismatching linked-pr', () => {
  const active = resolveActiveClaimForWriteGate(
    [
      wgClaimEvent(),
      wgHandoffEvent({ contextScope: 'issue-plus-pr', linkedPr: '999' }),
    ],
    {
      isTrustedAuthor: wgTrusted,
      forcedHandoffEnabled: true,
      expectedLinkedPrs: ['#359'],
      prFirstCommitAt: '2026-05-12T12:00:00Z',
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
});

test('Part B: summarizeClaimValidation accepts an issue-only handoff predating the PR', () => {
  const summary = summarizeClaimValidation([wgClaimEvent(), wgHandoffEvent()], {
    trustedMarkerLogins: ['cli-old', 'cli-new', 'kurone-kito'],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedLinkedPrs: ['#359'],
    prFirstCommitAt: '2026-05-12T12:00:00Z',
    expectedClaimId: 'claim-20260512T110000Z-337-new',
    expectedAgentId: 'cli-new',
  });
  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
});

test('Part B: summarizeClaimValidation rejects an issue-only handoff after the PR first commit', () => {
  const summary = summarizeClaimValidation([wgClaimEvent(), wgHandoffEvent()], {
    trustedMarkerLogins: ['cli-old', 'cli-new', 'kurone-kito'],
    forcedHandoffEnabled: true,
    isAuthorizedForcedHandoff: (forcedBy) => forcedBy === 'kurone-kito',
    expectedLinkedPrs: ['#359'],
    prFirstCommitAt: '2026-05-12T10:00:00Z',
    expectedClaimId: 'claim-20260512T090000Z-337-old',
    expectedAgentId: 'cli-old',
  });
  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T090000Z-337-old');
});

// ---------------------------------------------------------------------------
// #1310: the write-gate resolvers must honor a configured claimTiming.staleAge
// instead of being locked to the hardcoded 24h default. WG_OLD_CLAIM is
// created at 2026-05-12T09:00:00Z; the takeover claim below lands 20h later
// (2026-05-13T05:00:00Z) — squarely in the 18-24h gap the issue describes:
// stale under an 18h configured age, not stale under the old hardcoded 24h.
// ---------------------------------------------------------------------------

const WG_TAKEOVER_CLAIM_ID = 'claim-20260513T050000Z-337-new';
const EIGHTEEN_HOURS_MS = 18 * 60 * 60 * 1000;

function wgTakeoverEvent() {
  const body = `<!-- claimed-by: cli-new ${WG_TAKEOVER_CLAIM_ID} supersedes: claim-20260512T090000Z-337-old 2026-05-13T05:00:00Z branch: issue/337-feat -->`;
  return {
    body: [body, '', '_cli-new: issue claim — IDD automation marker._'].join(
      '\n',
    ),
    createdAt: '2026-05-13T05:00:00Z',
    author: { login: 'cli-new' },
  };
}

test('resolveActiveClaimForWriteGate recognizes a takeover claim inside a configured 18h staleAge', () => {
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgTakeoverEvent()],
    {
      isTrustedAuthor: wgTrusted,
      staleAgeMs: EIGHTEEN_HOURS_MS,
    },
  );
  assert.equal(active?.claimId, WG_TAKEOVER_CLAIM_ID);
  assert.equal(active?.agentId, 'cli-new');
});

test('resolveActiveClaimForWriteGate keeps the old claim active for the same 20h gap when staleAgeMs is explicitly the 24h default (#3270)', () => {
  // #3270: `staleAgeMs` is now a REQUIRED option (the type checker catches a
  // future caller that forgets it), so this can no longer be expressed by
  // omission the way the pre-#3270 version of this test did. A caller that
  // deliberately wants the distributed 24h default now passes
  // DEFAULT_STALE_AGE_MS explicitly -- the 20h-old claim is correctly still
  // NOT stale under that window, so the takeover does not activate.
  const active = resolveActiveClaimForWriteGate(
    [wgClaimEvent(), wgTakeoverEvent()],
    {
      isTrustedAuthor: wgTrusted,
      staleAgeMs: DEFAULT_STALE_AGE_MS,
    },
  );
  assert.equal(active?.claimId, 'claim-20260512T090000Z-337-old');
  assert.equal(active?.agentId, 'cli-old');
});

test('summarizeClaimValidation reports no claimLost for a takeover inside a configured 18h staleAge', () => {
  const summary = summarizeClaimValidation(
    [wgClaimEvent(), wgTakeoverEvent()],
    {
      trustedMarkerLogins: ['cli-old', 'cli-new'],
      expectedClaimId: WG_TAKEOVER_CLAIM_ID,
      expectedAgentId: 'cli-new',
      staleAgeMs: EIGHTEEN_HOURS_MS,
    },
  );
  assert.equal(summary.claimLost, false);
  assert.equal(summary.reason, 'match');
  assert.equal(summary.activeClaim.claimId, WG_TAKEOVER_CLAIM_ID);
});

test('summarizeClaimValidation reports claimLost for the same takeover when staleAgeMs is omitted (its own documented 24h default, #3270)', () => {
  // #3270: `summarizeClaimValidation` itself deliberately keeps `staleAgeMs`
  // OPTIONAL -- it has non-write-gate callers (status/summary building,
  // other tests) that must not be forced to thread a window they do not
  // care about. This is no longer "the #1310 bug" (every WRITE-GATE caller
  // now goes through `summarizeClaimValidationForWriteGate`, which makes
  // `staleAgeMs` required and closes the omission class of bug); it is this
  // primitive's own intended, documented fallback for a caller that
  // genuinely omits the window.
  const summary = summarizeClaimValidation(
    [wgClaimEvent(), wgTakeoverEvent()],
    {
      trustedMarkerLogins: ['cli-old', 'cli-new'],
      expectedClaimId: WG_TAKEOVER_CLAIM_ID,
      expectedAgentId: 'cli-new',
    },
  );
  assert.equal(summary.claimLost, true);
  assert.equal(summary.reason, 'claim-id-mismatch');
  assert.equal(summary.activeClaim.claimId, 'claim-20260512T090000Z-337-old');
});

// #3270: `readClaimStaleAgeMs` is the single shared config-read point
// `pre-merge-readiness.mts` (`readClaimStaleAgeMs(iddConfig)` at its own
// F2/F3 claim-gate call site) and `resume-claim-routing.mts`'s `loadPolicy`
// (`staleAgeMs: readClaimStaleAgeMs(typedConfig)`) both delegate to now --
// so a schema-invalid value necessarily resolves to the identical
// milliseconds in both by construction, not by two independently-maintained
// parsers happening to agree. Before #3270, resume-claim-routing.mts had its
// own loose, case-insensitive local `parseDurationToMs` that accepted
// `pt12h` as 12h, while `pre-merge-readiness.mts`'s case-sensitive
// `normalizePolicyConfig` fell back to the 24h default -- a genuine
// cross-helper divergence this test pins against regressing.
test('readClaimStaleAgeMs resolves a schema-invalid claimTiming.staleAge (lowercase "pt12h") to the distributed 24h default', () => {
  assert.equal(
    readClaimStaleAgeMs({ claimTiming: { staleAge: 'pt12h' } }),
    DEFAULT_STALE_AGE_MS,
  );
  // A well-formed, case-correct value still parses normally.
  assert.equal(
    readClaimStaleAgeMs({ claimTiming: { staleAge: 'PT12H' } }),
    12 * 60 * 60 * 1000,
  );
  // Absent config: same distributed default.
  assert.equal(readClaimStaleAgeMs(null), DEFAULT_STALE_AGE_MS);
});

test('buildPreMergeReadinessSummary threads staleAgeMs to the F2/F3 claim gate (#1310)', () => {
  // End-to-end proof that the merge-gate aggregator itself (not just the
  // underlying write-gate resolvers) honors a configured claimTiming.staleAge:
  // the same 20h-gap takeover from the tests above, driven through the full
  // buildPreMergeReadinessSummary entry point pre-merge-readiness.mts calls.
  const prHeadSha = '1111111111111111111111111111111111111111';
  const now = '2026-05-14T00:00:00Z';
  const claimEvents = [wgClaimEvent(), wgTakeoverEvent()];

  const withConfiguredStaleAge = buildPreMergeReadinessSummary(
    { prHeadSha, claimEvents },
    {
      now,
      trustedMarkerLogins: ['cli-old', 'cli-new'],
      staleAgeMs: EIGHTEEN_HOURS_MS,
    },
  );
  const claimWithConfiguredStaleAge = withConfiguredStaleAge.claim as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(
    claimWithConfiguredStaleAge.activeClaim.claimId,
    WG_TAKEOVER_CLAIM_ID,
  );

  const withoutStaleAgeOverride = buildPreMergeReadinessSummary(
    { prHeadSha, claimEvents },
    { now, trustedMarkerLogins: ['cli-old', 'cli-new'] },
  );
  const claimWithoutStaleAgeOverride = withoutStaleAgeOverride.claim as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(
    claimWithoutStaleAgeOverride.activeClaim.claimId,
    'claim-20260512T090000Z-337-old',
  );
});

// Shape of a real execFileSync('gh', ...) failure: exit code 1 with the true
// HTTP status carried in stderr (mirrors gh-http-status.test.mts). gh writes a
// 404 response body to stdout, so fetchBranchRulesets must discriminate on the
// thrown status rather than on an empty body.
const ghHttpError = (httpStatus: number, label: string) =>
  Object.assign(new Error('Command failed'), {
    status: 1,
    stderr: `gh: ${label} (HTTP ${httpStatus})`,
  });

const oneRulesetRule = [{ ruleset_id: 1 }] as Parameters<
  typeof fetchBranchRulesets
>[2];

test('fetchBranchRulesets skips a 404 ruleset detail without throwing', () => {
  const seen: string[] = [];
  const result = fetchBranchRulesets(
    'o',
    'r',
    oneRulesetRule,
    false,
    (path) => {
      seen.push(path);
      throw ghHttpError(404, 'Not Found');
    },
  );
  assert.equal(seen.length, 1);
  assert.match(seen[0] ?? '', /\/rulesets\/1$/);
  assert.deepEqual(result.value, []);
});

test('fetchBranchRulesets keeps real rulesets and drops empty results', () => {
  const rules = [{ ruleset_id: 1 }, { ruleset_id: 2 }] as Parameters<
    typeof fetchBranchRulesets
  >[2];
  const result = fetchBranchRulesets('o', 'r', rules, false, (path) =>
    path.endsWith('/1') ? { id: 1, current_user_can_bypass: 'always' } : {},
  );
  assert.deepEqual(result.value, [
    { id: 1, current_user_can_bypass: 'always' },
  ]);
  assert.equal(result.unreadable, false);
});

test('fetchBranchRulesets propagates a non-404 fetch error instead of coercing to "no ruleset"', () => {
  const boom = ghHttpError(403, 'API rate limit exceeded');
  assert.throws(
    () =>
      fetchBranchRulesets('o', 'r', oneRulesetRule, false, () => {
        throw boom;
      }),
    (error: unknown) => error === boom,
  );
});

// #1380: GitHub's "Get a repository ruleset" reference documents only
// `200`/`404`/`500` for this endpoint -- no `403` -- so a `404` here is
// structurally ambiguous the same way #1377 established for the other two
// governance reads (see `fetchGovernanceJson`'s doc comment for the full
// citation set).
test('fetchBranchRulesets marks a masked-404 ruleset detail as unreadable by default (fail closed)', () => {
  const result = fetchBranchRulesets('o', 'r', oneRulesetRule, false, () => {
    throw ghHttpError(404, 'Not Found');
  });
  assert.deepEqual(result, { value: [], unreadable: true });
});

test('fetchBranchRulesets trusts a masked-404 ruleset detail as genuinely empty when ciGate.trustEmptyProtectionReads opts in', () => {
  const result = fetchBranchRulesets('o', 'r', oneRulesetRule, true, () => {
    throw ghHttpError(404, 'Not Found');
  });
  assert.deepEqual(result, { value: [], unreadable: false });
});

// #1377: neither `branches/{branch}/protection` nor `rules/branches/{branch}`
// documents a `403` response at all (only `200`/`404`), so a `404` is
// structurally ambiguous between "genuinely nothing configured" and "the
// token cannot read this" (see idd-ci.instructions.md's Required-check
// discovery step 4 for the citations). fetchGovernanceJson is the shared
// helper that both reads go through.
test('fetchGovernanceJson passes a successful fetch through unchanged', () => {
  const result = fetchGovernanceJson(
    'repos/o/r/branches/main/protection',
    false,
    false,
    {},
    () => ({ required_status_checks: { contexts: ['lint'] } }),
  );
  assert.deepEqual(result, {
    value: { required_status_checks: { contexts: ['lint'] } },
    unreadable: false,
  });
});

test('fetchGovernanceJson treats a 404 as unreadable by default (fail closed)', () => {
  const result = fetchGovernanceJson(
    'repos/o/r/branches/main/protection',
    false,
    false,
    {},
    () => {
      throw ghHttpError(404, 'Branch not protected');
    },
  );
  assert.deepEqual(result, { value: {}, unreadable: true });
});

test('fetchGovernanceJson trusts a 404 as genuinely empty when ciGate.trustEmptyProtectionReads opts in', () => {
  const result = fetchGovernanceJson(
    'repos/o/r/branches/main/protection',
    false,
    true,
    {},
    () => {
      throw ghHttpError(404, 'Branch not protected');
    },
  );
  assert.deepEqual(result, { value: {}, unreadable: false });
});

test('fetchGovernanceJson propagates a non-404 fetch error instead of coercing to "unreadable"', () => {
  const boom = ghHttpError(403, 'Forbidden');
  assert.throws(
    () =>
      fetchGovernanceJson(
        'repos/o/r/rules/branches/main',
        true,
        false,
        [],
        () => {
          throw boom;
        },
      ),
    (error: unknown) => error === boom,
  );
});

// gh api writes the JSON error body to stdout on a non-2xx response, so an
// allowed HTTP status must yield an empty result rather than that error object.
const ghHttpErrorWithStdout = (
  httpStatus: number,
  label: string,
  stdout: string,
) => Object.assign(ghHttpError(httpStatus, label), { stdout });

test('resolveToleratedGhFailure yields empty for an allowed HTTP status, not the gh error body on stdout', () => {
  const error = ghHttpErrorWithStdout(
    404,
    'Not Found',
    '{"message":"Not Found","documentation_url":"https://docs","status":"404"}',
  );
  // Empty (not the 3-key error object) is what ghApiJson coerces to {} / []
  // for an allowed 404 — see its `if (!raw) return paginate ? [] : {}` branch.
  assert.equal(
    resolveToleratedGhFailure(error, { allowHttpStatuses: [404] }),
    '',
  );
});

test('resolveToleratedGhFailure prefers an allowed HTTP status over a tolerated exit code', () => {
  // Both options set on the same failure: a tolerated 404 whose JSON error body
  // also lands on stdout under a tolerated exit code must still yield empty — the
  // allowHttpStatuses branch wins so the error body never leaks through.
  const error = ghHttpErrorWithStdout(
    404,
    'Not Found',
    '{"message":"Not Found","status":"404"}',
  );
  assert.equal(
    resolveToleratedGhFailure(error, {
      allowStatuses: [1],
      allowHttpStatuses: [404],
    }),
    '',
  );
});

test('resolveToleratedGhFailure derives an allowed status from a JSON error body when stderr lacks (HTTP nnn)', () => {
  // deriveGhHttpStatus also reads a JSON "status" field, so a 404 whose status
  // appears only in the body (not in an stderr `(HTTP 404)` suffix) still
  // resolves to empty for an allowed 404 — robustness the local regex lacked.
  const error = Object.assign(new Error('Command failed'), {
    status: 1,
    stdout: '{"message":"Not Found","status":"404"}',
  });
  assert.equal(
    resolveToleratedGhFailure(error, { allowHttpStatuses: [404] }),
    '',
  );
});

test('resolveToleratedGhFailure re-throws (returns undefined) for a non-allowed HTTP status', () => {
  const error = ghHttpErrorWithStdout(
    403,
    'API rate limit exceeded',
    '{"message":"API rate limit exceeded"}',
  );
  assert.equal(
    resolveToleratedGhFailure(error, { allowHttpStatuses: [404] }),
    undefined,
  );
});

test('resolveToleratedGhFailure keeps the allowStatuses path returning JSON stdout', () => {
  // The exit-code path is unchanged: it returns stdout when the body is the
  // wanted JSON (e.g. the checks rollup exits non-zero but still prints data).
  const error = Object.assign(new Error('Command failed'), {
    status: 8,
    stdout: '[{"state":"SUCCESS"}]',
  });
  assert.equal(
    resolveToleratedGhFailure(error, { allowStatuses: [1, 8] }),
    '[{"state":"SUCCESS"}]',
  );
});

test('resolveToleratedGhFailure ignores non-JSON allowStatuses stdout and falls through', () => {
  // A tolerated exit code whose stdout is not JSON is not a usable result; with
  // no matching HTTP status it returns undefined so runGh re-throws.
  const error = Object.assign(new Error('Command failed'), {
    status: 1,
    stdout: 'some plain log line',
    stderr: 'gh: boom',
  });
  assert.equal(
    resolveToleratedGhFailure(error, { allowStatuses: [1] }),
    undefined,
  );
});

// #2353 (Codex review on PR #2370, second follow-up): a declaration's own
// `startedAt` is generated before the `--declare --apply` interactive
// confirmation prompt, while the GitHub comment's `createdAt` is stamped
// only once the maintainer confirms posting. Use the LATER of the two as
// the "declaration became a real, postable fact" cutoff.
test('resolveDeclarationActiveSince uses createdAt when it is later than startedAt (the pause-at-prompt case)', () => {
  assert.equal(
    resolveDeclarationActiveSince({
      startedAt: '2026-05-12T00:00:00Z',
      createdAt: '2026-05-12T00:05:00Z', // maintainer paused 5 minutes at the prompt
    }),
    '2026-05-12T00:05:00.000Z',
  );
});

test('resolveDeclarationActiveSince uses startedAt when it is later than createdAt (the ordinary case)', () => {
  assert.equal(
    resolveDeclarationActiveSince({
      startedAt: '2026-05-12T00:05:00Z',
      createdAt: '2026-05-12T00:00:00Z',
    }),
    '2026-05-12T00:05:00.000Z',
  );
});

test('resolveDeclarationActiveSince falls back to startedAt alone when createdAt is the schema-documented "none" sentinel', () => {
  assert.equal(
    resolveDeclarationActiveSince({
      startedAt: '2026-05-12T00:00:00Z',
      createdAt: 'none',
    }),
    '2026-05-12T00:00:00.000Z',
  );
});

test('resolveDeclarationActiveSince returns empty when both timestamps are unparseable', () => {
  assert.equal(
    resolveDeclarationActiveSince({ startedAt: '', createdAt: 'none' }),
    '',
  );
});

test('resolveDeclarationActiveSince returns empty for a null declaration', () => {
  assert.equal(resolveDeclarationActiveSince(null), '');
});

// #1483: normalizeStatusCheckRollupEntry replaced the old `gh pr checks`
// data source with `statusCheckRollup`, so its output must stay behaviorally
// identical to what `gh pr checks --json name,state,completedAt` reported
// for the same underlying data (verified empirically against this
// repository's own live PRs before this change shipped) while also
// surfacing the new `type` / `workflowName` producer-identity fields.
test('normalizeStatusCheckRollupEntry: a completed CheckRun reports its conclusion as state', () => {
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'CheckRun',
    name: 'idd-advisory-convergence',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    completedAt: '2026-07-18T03:47:01Z',
    startedAt: '2026-07-18T03:44:12Z',
    workflowName: 'IDD advisory-convergence gate',
  });
  assert.deepEqual(result, {
    name: 'idd-advisory-convergence',
    state: 'SUCCESS',
    completedAt: '2026-07-18T03:47:01Z',
    startedAt: '2026-07-18T03:44:12Z',
    type: 'check-run',
    workflowName: 'IDD advisory-convergence gate',
  });
});

test('normalizeStatusCheckRollupEntry: an in-progress CheckRun reports its raw status as state, not a stale conclusion', () => {
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'CheckRun',
    name: 'lint',
    status: 'IN_PROGRESS',
    conclusion: '',
    completedAt: '0001-01-01T00:00:00Z',
    workflowName: 'Linting workflow',
  });
  assert.equal(result.state, 'IN_PROGRESS');
  assert.equal(result.completedAt, '0001-01-01T00:00:00Z');
  assert.equal(result.type, 'check-run');
});

test('normalizeStatusCheckRollupEntry: a StatusContext reports its own state and name from context, with no workflowName', () => {
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: 'CodeRabbit',
    state: 'success',
  });
  assert.deepEqual(result, {
    name: 'CodeRabbit',
    state: 'SUCCESS',
    completedAt: '0001-01-01T00:00:00Z',
    startedAt: '0001-01-01T00:00:00Z',
    type: 'status-context',
    workflowName: '',
  });
});

test('normalizeStatusCheckRollupEntry: a StatusContext with no completedAt field defaults to the zero-value sentinel', () => {
  // StatusContext has no completedAt in the GraphQL schema at all (only
  // CheckRun does); the entry omits the field entirely rather than sending
  // an empty string, so this covers the `?? ZERO_SENTINEL_TIMESTAMP`
  // fallback path distinctly from an entry that sends `completedAt: ''`.
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: 'some-legacy-status',
    state: 'PENDING',
  });
  assert.equal(result.completedAt, '0001-01-01T00:00:00Z');
});

// PR #1506 review findings (Copilot, on #1483's implementation): the
// commit-status vocabulary (`error`/`failure`/`pending`/`success`) only
// partly overlaps the check-run vocabulary `classifyCiChecks` understands.
// `gh pr checks`'s prior flattened read normalized both vocabularies into
// one `state` field; this data-source swap makes that this module's own
// responsibility, so cover the two divergent tokens explicitly.
test('normalizeStatusCheckRollupEntry: a StatusContext ERROR normalizes to FAILURE, not an unrecognized state', () => {
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: 'legacy-ci',
    state: 'error',
  });
  assert.equal(result.state, 'FAILURE');
});

test('normalizeStatusCheckRollupEntry: a StatusContext PENDING normalizes to IN_PROGRESS, not an unrecognized state', () => {
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: 'legacy-ci',
    state: 'pending',
  });
  assert.equal(result.state, 'IN_PROGRESS');
});

// E10 follow-up (this PR's own critique pass): the commit-status `state`
// GraphQL enum (`StatusState`) actually has 5 members, not the 4 the
// original fix accounted for -- `EXPECTED` (a required status check
// configured for this ref but not yet reported at all) is also still
// "not done", not a failure, so it maps the same way PENDING does.
test('normalizeStatusCheckRollupEntry: a StatusContext EXPECTED normalizes to IN_PROGRESS, not an unrecognized state', () => {
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: 'legacy-ci',
    state: 'expected',
  });
  assert.equal(result.state, 'IN_PROGRESS');
});

test('normalizeStatusCheckRollupEntry: a StatusContext ERROR reaches classifyCiChecks as a genuine failure, end to end', () => {
  // The isolated mapping test above only proves the translation table
  // works; this proves the translated value actually makes
  // classifyCiChecks treat it as failing rather than silently landing in
  // its 'unknown' bucket (unrecognized state literals fall through every
  // bucket check).
  const normalized = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: 'legacy-ci',
    state: 'error',
  });
  assert.equal(classifyCiChecks([normalized]).status, 'failed');
});

test('normalizeStatusCheckRollupEntry: a CheckRun with no status field at all defaults to UNKNOWN, not an empty string', () => {
  // Distinct from the existing "in-progress" test: this entry omits
  // `status` entirely (a malformed/unexpected entry), which previously
  // fell through to state: '' -- a value classifyCiChecks does not
  // recognize as any bucket, unlike the explicit 'UNKNOWN' fallback the
  // completed-with-no-conclusion branch already had.
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'CheckRun',
    name: 'malformed-entry',
  });
  assert.equal(result.state, 'UNKNOWN');
});

test('normalizeStatusCheckRollupEntry: whitespace-padded fields are trimmed consistently', () => {
  const checkRun = normalizeStatusCheckRollupEntry({
    __typename: 'CheckRun',
    name: '  padded-name  ',
    status: '  COMPLETED  ',
    conclusion: '  SUCCESS  ',
    workflowName: '  Some Workflow  ',
  });
  assert.equal(checkRun.name, 'padded-name');
  assert.equal(checkRun.state, 'SUCCESS');
  assert.equal(checkRun.workflowName, 'Some Workflow');

  const statusContext = normalizeStatusCheckRollupEntry({
    __typename: 'StatusContext',
    context: '  padded-context  ',
    state: '  success  ',
  });
  assert.equal(statusContext.name, 'padded-context');
  assert.equal(statusContext.state, 'SUCCESS');
});

test('normalizeStatusCheckRollupEntry: an unrecognized __typename falls back to the CheckRun shape', () => {
  // Mirrors ci-wait-state.mts's own "StatusContext, else check-run" branch
  // structure: any future GraphQL union member normalizes as a check-run
  // rather than being silently dropped.
  const result = normalizeStatusCheckRollupEntry({
    __typename: 'SomeFutureUnionMember',
    name: 'future-check',
    status: 'COMPLETED',
    conclusion: 'NEUTRAL',
    completedAt: '2026-07-18T00:00:00Z',
  });
  assert.equal(result.type, 'check-run');
  assert.equal(result.state, 'NEUTRAL');
});

test('parseArgs: valid --pr / --claim-issue parse to positive integers', () => {
  const args = parseArgs(['--pr', '1082', '--claim-issue', '1076']);
  assert.equal(args.prNumber, 1082);
  assert.equal(args.claimIssueNumber, 1076);
  assert.equal(args.claimless, false);
});

test('parseArgs: --claimless is accepted alone and rejects claim flags (#2017)', () => {
  const args = parseArgs(['--pr', '1082', '--claimless']);
  assert.equal(args.prNumber, 1082);
  assert.equal(args.claimIssueNumber, null);
  assert.equal(args.claimless, true);
  assert.throws(
    () => parseArgs(['--pr', '1082', '--claimless', '--claim-issue', '1076']),
    /--claimless cannot be combined with --claim-issue/,
  );
  assert.throws(
    () => parseArgs(['--pr', '1082', '--claimless', '--claim-id', 'abc']),
    /--claimless cannot be combined with --claim-id/,
  );
});

test('parseArgs: --nonce (#1528) defaults to empty and round-trips when given', () => {
  const withoutNonce = parseArgs(['--pr', '1082', '--claim-issue', '1076']);
  assert.equal(withoutNonce.nonce, '');

  const withNonce = parseArgs([
    '--pr',
    '1082',
    '--claim-issue',
    '1076',
    '--nonce',
    'nonce-mine',
  ]);
  assert.equal(withNonce.nonce, 'nonce-mine');
});

test('parseArgs: a flag-shaped value throws instead of consuming the flag', () => {
  // `--pr --json` must fail fast, not parse `--json` into the PR number.
  assert.throws(() => parseArgs(['--pr', '--json']), /missing value/);
  assert.throws(
    () => parseArgs(['--pr', '1082', '--claim-issue', '--owner']),
    /missing value/,
  );
  assert.throws(() => parseArgs(['--pr']), /missing value/);
});

test('parseArgs: an unknown argument throws', () => {
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['1082']), /unknown argument/);
});

test('parseArgs: a non-positive / non-integer number throws a clear message', () => {
  assert.throws(() => parseArgs(['--pr', '0']), /invalid --pr value/);
  assert.throws(() => parseArgs(['--pr', '-5']), /invalid --pr value/);
  assert.throws(() => parseArgs(['--pr', '12abc']), /invalid --pr value/);
  assert.throws(
    () => parseArgs(['--claim-issue', '0']),
    /invalid --claim-issue value/,
  );
});

// #2707: neither --claimless nor --claim-issue supplied is still a thrown
// Error from collectPreMergeReadiness itself (unchanged contract for a
// direct function caller) -- the CLI entrypoint's own try/catch, tested via
// renderCliUsageError below, is what turns this into a structured,
// non-crashing stdout error for a subprocess caller.
test('collectPreMergeReadiness: neither --claimless nor --claim-issue throws (#2707)', () => {
  assert.throws(
    () => collectPreMergeReadiness(['--pr', '1']),
    /missing required --claim-issue <number> argument/,
  );
});

test('renderCliUsageError: names --claimless as the fix for the missing-claim-issue error (#2707)', () => {
  const result = renderCliUsageError(
    new Error('missing required --claim-issue <number> argument'),
  );
  assert.equal(
    result.error,
    'missing required --claim-issue <number> argument',
  );
  assert.match(result.hint ?? '', /--claimless/);
});

test('renderCliUsageError: an unrelated error carries no --claimless hint (#2707)', () => {
  const result = renderCliUsageError(
    new Error('missing required --pr <number> argument'),
  );
  assert.equal(result.error, 'missing required --pr <number> argument');
  assert.equal(result.hint, undefined);
});

test('renderCliUsageError: a non-Error thrown value still renders a string error (#2707)', () => {
  const result = renderCliUsageError('some non-Error throw');
  assert.equal(result.error, 'some non-Error throw');
  assert.equal(result.hint, undefined);
});

// --- #3541: --now CLI-boundary normalization --------------------------------

test('collectPreMergeReadiness: an offset --now is normalized to canonical UTC before buildPreMergeReadinessSummary sees it', () => {
  const port = closingSetSmokeFakePort();
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-09-27T02:20:20+09:00',
    ],
    () => port,
    () => ({}),
  );
  assert.equal(report.now, '2026-09-26T17:20:20Z');
});

test("collectPreMergeReadiness: a malformed --now throws a one-line error naming --now, caught cleanly by main()'s existing try/catch (#2707 pattern)", () => {
  const port = closingSetSmokeFakePort();
  assert.throws(
    () =>
      collectPreMergeReadiness(
        ['--pr', '1', '--claim-issue', '7', '--now', 'Sep 27 2026'],
        () => port,
        () => ({}),
      ),
    /--now/,
  );
});

test('renderCliUsageError: a malformed --now renders as a clean one-line error naming --now, with no --claimless hint', () => {
  const port = closingSetSmokeFakePort();
  let caught: unknown;
  try {
    collectPreMergeReadiness(
      ['--pr', '1', '--claim-issue', '7', '--now', 'Sep 27 2026'],
      () => port,
      () => ({}),
    );
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'expected collectPreMergeReadiness to throw');
  const result = renderCliUsageError(caught);
  assert.match(result.error, /--now/);
  assert.equal(result.hint, undefined);
});

const CHANGED_FILES_READ_ARGV = [
  '--pr',
  '1',
  '--claim-issue',
  '7',
  '--owner',
  'o',
  '--repo',
  'r',
  '--now',
  '2026-08-01T00:00:00Z',
];

test('collectPreMergeReadiness: a changed-files response limit renders unavailable (#3597)', () => {
  const port = {
    ...closingSetSmokeFakePort(),
    listChangeRequestChangedFiles() {
      throw new GhPaginatedResponseLimitError(
        GH_API_PAGINATED_MAX_BYTES,
        GH_API_PAGINATED_MAX_BYTES + 1,
      );
    },
  };
  assert.throws(
    () =>
      collectPreMergeReadiness(
        CHANGED_FILES_READ_ARGV,
        () => port,
        () => ({}),
      ),
    (error: unknown) => {
      const rendered = renderCliUsageError(error);
      assert.equal(rendered.hint, undefined);
      assert.match(rendered.error, /exceeded/);
      assert.deepEqual(rendered.changedFiles, {
        status: 'unavailable',
        recovery: {
          reason: 'response-limit',
          limitBytes: GH_API_PAGINATED_MAX_BYTES,
          observedBytes: GH_API_PAGINATED_MAX_BYTES + 1,
        },
      });
      return true;
    },
  );
});

test('collectPreMergeReadiness: any other changed-files read failure renders process-transport (#3597)', () => {
  const port = {
    ...closingSetSmokeFakePort(),
    listChangeRequestChangedFiles() {
      throw new Error('simulated changed-files transport failure');
    },
  };
  assert.throws(
    () =>
      collectPreMergeReadiness(
        CHANGED_FILES_READ_ARGV,
        () => port,
        () => ({}),
      ),
    (error: unknown) => {
      const rendered = renderCliUsageError(error);
      assert.equal(rendered.error, 'simulated changed-files transport failure');
      assert.equal(rendered.hint, undefined);
      assert.deepEqual(rendered.changedFiles, {
        status: 'unavailable',
        recovery: {
          reason: 'process-transport',
          limitBytes: null,
          observedBytes: null,
        },
      });
      return true;
    },
  );
});

test('buildPreMergeReadinessSummary: claimless emits not-applicable ownership (#2017)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    claimless: true,
  });
  const claim = summary.claim as {
    reason: string;
    claimLost: boolean;
    expectedClaimId: string;
    activeClaimPresent: boolean;
    activeClaim: { claimId: string };
  };
  assert.equal(claim.reason, 'not-applicable');
  assert.equal(claim.claimLost, false);
  assert.equal(claim.expectedClaimId, 'none');
  assert.equal(claim.activeClaimPresent, false);
  assert.equal(claim.activeClaim.claimId, 'none');
  const blockers = summary.blockers as { gate: string }[];
  assert.equal(
    blockers.some((blocker) => blocker.gate === 'claim-ownership'),
    false,
  );
});

test('buildPreMergeReadinessSummary embeds a strict ready/blockers rollup', () => {
  // A clean fixture built WITHOUT dispositionEvidence fails closed on that
  // gate (it is absent), matching the executor's fail-closed behavior.
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, fixture.options);

  // `ready` is exactly `blockers.length === 0`, and `blockers` is the shared
  // rollup applied to the summary itself (single source of the merge-gate AND).
  const blockers = summary.blockers as { gate: string }[];
  assert.equal(summary.ready, blockers.length === 0);
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  assert.deepEqual(
    blockers.map((blocker) => blocker.gate),
    ['disposition-evidence'],
  );

  // With every gate satisfied (including a proceed disposition), the collector
  // rolls up to ready:true / blockers:[].
  const ready = buildPreMergeReadinessSummary(
    { ...fixture.input },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  const readyBlockers = ready.blockers as { gate: string }[];
  assert.deepEqual(ready.blockers, computePreMergeReadinessBlockers(ready));
  assert.equal(ready.ready, readyBlockers.length === 0);
});

// #1570: a caller-supplied terminal-unavailability verdict (computed
// upstream from buildCopilotRecoverySummary, advisory-wait-state.mts, since
// this file cannot import it without an import cycle) must add a dedicated
// `copilot-terminal-unavailable` blocker -- distinct from, and additive to,
// the existing `advisory-wait` gate above -- unless a valid maintainer
// external-check waiver for the `idd-advisory-convergence` selector exists
// on current HEAD, bound to the expected claim.
function advisoryWaitOf(summary: unknown): {
  copilotUnavailable: boolean;
  copilotUnavailableWaived: boolean;
  lastCopilotCommit?: string | null;
} {
  return (summary as { advisoryWait: Record<string, unknown> })
    .advisoryWait as {
    copilotUnavailable: boolean;
    copilotUnavailableWaived: boolean;
    lastCopilotCommit?: string | null;
  };
}

test('#1570: buildPreMergeReadinessSummary blocks on copilot-terminal-unavailable, and a valid maintainer waiver for idd-advisory-convergence clears it', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];

  const blocked = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    copilotUnavailable: true,
    waivableCheckSelectors,
    externalCheckWaiverMaxValidity: 'PT24H',
    resolveWaiverAuthority: () => ({
      outcome: 'found' as const,
      roleName: 'admin',
    }),
  });
  assert.equal(advisoryWaitOf(blocked).copilotUnavailable, true);
  assert.equal(advisoryWaitOf(blocked).copilotUnavailableWaived, false);
  const blockedGates = (blocked.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(blockedGates.includes('copilot-terminal-unavailable'));
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));

  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason:
      'Copilot review API confirmed unavailable; recovery cycles exhausted',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });
  const waived = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        {
          id: 'terminal-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      copilotUnavailable: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
    },
  );
  assert.equal(advisoryWaitOf(waived).copilotUnavailable, true);
  assert.equal(advisoryWaitOf(waived).copilotUnavailableWaived, true);
  const waivedGates = (waived.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(!waivedGates.includes('copilot-terminal-unavailable'));
  assert.deepEqual(waived.blockers, computePreMergeReadinessBlockers(waived));

  // Backward compatible: omitting copilotUnavailable entirely never adds
  // the blocker (unmigrated callers see unchanged behavior).
  const unmigrated = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });
  assert.equal(advisoryWaitOf(unmigrated).copilotUnavailable, false);
  assert.equal(advisoryWaitOf(unmigrated).copilotUnavailableWaived, false);
  assert.ok(
    !(unmigrated.blockers as { gate: string }[])
      .map((blocker) => blocker.gate)
      .includes('copilot-terminal-unavailable'),
  );
});

// #2021: a posted, otherwise-valid `idd-advisory-convergence` waiver must
// only make the REQUIRED CHECK itself `coveredByWaiver` once the SAME
// deadline/terminal precondition `advisory-convergence.mts`'s own gate
// enforces has also opened -- the configured deadline anchored on when GitHub first recorded the current HEAD
// or proven terminal Copilot unavailability.
// Before this fix, `pre-merge-readiness.mjs` reported `coveredByWaiver: true`
// (and therefore `ready: true`) the moment a valid waiver marker existed,
// regardless of whether either precondition had opened -- sending a session
// into a `gh pr merge` GitHub rejects outright (root cause of #2021).
function ciCheckByName(
  summary: unknown,
  name: string,
): Record<string, unknown> | undefined {
  const checks = (summary as { ci: { checks: Record<string, unknown>[] } }).ci
    .checks;
  return checks.find((check) => check.name === name);
}

// Typed from `buildPreMergeReadinessSummary`'s own first-parameter shape
// (not `Record<string, unknown>`, which carries no NAMED properties and
// would make a later `{ ...input, comments: [...] }` spread silently drop
// required fields like `prHeadSha` from the inferred type) so this helper
// stays real-input-shape-checked without reaching for `any`.
type PreMergeReadinessInput = Parameters<
  typeof buildPreMergeReadinessSummary
>[0];

function withAdvisoryConvergenceRequiredCheck(fixture: {
  input: PreMergeReadinessInput;
}): PreMergeReadinessInput {
  const branchRules = (fixture.input.branchRules ?? []).map((rule) =>
    rule.type === 'required_status_checks'
      ? {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'lint' },
              { context: 'idd-advisory-convergence' },
            ],
          },
        }
      : rule,
  );
  const checks = [
    ...(fixture.input.checks ?? []),
    {
      name: 'idd-advisory-convergence',
      state: 'FAILURE',
      // #2034: after every waiver `createdAt` (`2026-05-12T00:00:00Z`) this
      // helper's callers post, so the rerun-freshness gate does not withhold
      // coverage in the "should be covered" cases below -- those tests cover
      // #2021's precondition and #2046's mode gating specifically, not #2034.
      // `startedAt` is also after that same moment (Codex review round 4 on
      // PR #2370: the #2353 `treatAsCoveredByWaiver` cutoff anchors on
      // `startedAt`, not `completedAt`).
      startedAt: '2026-05-12T00:15:00Z',
      completedAt: '2026-05-12T00:30:00Z',
    },
  ];
  return { ...fixture.input, branchRules, checks };
}

test('#2021: idd-advisory-convergence waiver posted but precondition window not yet open leaves the check blocked', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const blocked = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'deadline-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // HEAD committed 1h before `now` (2026-05-12T00:00:00Z): only 60
      // elapsed minutes against the 1440-minute (24h) default deadline, so
      // the deadline has not passed. copilotUnavailable is omitted (false),
      // so terminal unavailability is not proven either -- neither
      // precondition is open.
      advisoryConvergenceHeadCommittedAt: '2026-05-11T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-11T23:00:00Z',
    },
  );

  const precondition = (
    blocked as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.deadlineMinutes, 1440);
  assert.equal(precondition.elapsedMinutes, 60);
  assert.equal(precondition.deadlinePassed, false);
  assert.equal(precondition.terminalUnavailable, false);
  assert.equal(precondition.open, false);

  // The raw waiver evidence still reports the marker as valid (it is a real,
  // otherwise-valid waiver) -- only ci.coveredByWaiver is withheld.
  const waiverEvidence = (blocked.waiverEvidence as { valid: unknown[] }).valid;
  assert.equal(waiverEvidence.length, 1);

  const check = ciCheckByName(blocked, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  assert.equal(
    (blocked.ci as Record<string, unknown>).requiredChecksPassing,
    false,
  );
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));
  const ciBlocker = (
    blocked.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.ok(ciBlocker, 'expected a ci blocker');
  assert.match(
    ciBlocker?.detail ?? '',
    /not yet covering "idd-advisory-convergence"/,
  );
  assert.match(
    ciBlocker?.detail ?? '',
    /deadline\/terminal precondition has not opened/,
  );
  assert.match(ciBlocker?.detail ?? '', /remainingMinutes=1380/);
});

// #2021: the precondition gate must also close a GLOB-selector waiver that
// would otherwise cover the check by name (e.g. `idd-*`), not just a
// literal `idd-advisory-convergence` selector -- `summarizeRequiredChecks`'s
// own `coveredByWaiver` matches via `matchCheckSelectorLocal` (glob-aware),
// so a strict `===` precondition filter would let a glob waiver slip
// through uncontrolled while `advisory-convergence.mts`'s own exact-match
// gate would never count it, reproducing the exact false-`ready` class
// this issue exists to close.
test('#2021: a glob-selector waiver (e.g. idd-*) is also withheld from coveredByWaiver while the precondition is closed', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [{ selector: 'idd-*', matchMode: 'glob' }];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-*',
    reason: 'blanket idd-* waiver posted by mistake',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const blocked = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'glob-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // Precondition closed: deadline not passed, terminal not proven.
      advisoryConvergenceHeadCommittedAt: '2026-05-11T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-11T23:00:00Z',
    },
  );

  const precondition = (
    blocked as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.open, false);

  // The raw waiver evidence still reports the glob marker as valid.
  const waiverEvidence = (blocked.waiverEvidence as { valid: unknown[] }).valid;
  assert.equal(waiverEvidence.length, 1);

  const check = ciCheckByName(blocked, 'idd-advisory-convergence');
  assert.equal(
    check?.coveredByWaiver,
    undefined,
    'a glob waiver must not cover the check while the precondition is closed',
  );
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));
});

// #2021 (Codex review finding 1 on PR #2033): a glob-selector waiver must
// stay withheld from `coveredByWaiver` even AFTER the deadline/terminal
// precondition opens -- `advisory-convergence.mts`'s own `waived`
// computation only counts an EXACT selector match
// (`entry.checkSelector === waiverCheckSelector`), never a glob, so a
// glob-only waiver never converges that gate no matter how long the
// deadline waits. Distinct from the sibling test above, which covers the
// precondition-CLOSED case for the same glob selector.
test('#2021: a glob-selector waiver (e.g. idd-*) still does not cover coveredByWaiver once the precondition opens (only an exact selector match does)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [{ selector: 'idd-*', matchMode: 'glob' }];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-*',
    reason: 'blanket idd-* waiver posted by mistake',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const blocked = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'glob-waiver-open',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // Precondition OPEN this time: deadline has passed.
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-10T23:00:00Z',
    },
  );

  const precondition = (
    blocked as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(
    precondition.open,
    true,
    'sanity check: the precondition is open',
  );

  const check = ciCheckByName(blocked, 'idd-advisory-convergence');
  assert.equal(
    check?.coveredByWaiver,
    undefined,
    'a glob-only waiver must never cover this check, even once the precondition opens',
  );
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));
  const ciBlocker = (
    blocked.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.match(
    ciBlocker?.detail ?? '',
    /no posted waiver has a selector that EXACTLY equals/,
  );
});

// #2021 (Codex review finding 2 on PR #2033): withholding coveredByWaiver
// for idd-advisory-convergence must not strip the SAME glob waiver's
// coverage of a completely unrelated check it also names -- the exclusion
// must be surgical, per check name, not a removal of the whole waiver
// entry.
test('#2021: withholding coverage from idd-advisory-convergence does not remove the same glob waiver from an unrelated check', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (
    fixture.input.branchRules as Record<string, unknown>[]
  ).map((rule) =>
    rule.type === 'required_status_checks'
      ? {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'lint' },
              { context: 'idd-advisory-convergence' },
              { context: 'idd-security' },
            ],
          },
        }
      : rule,
  );
  const checks = [
    ...(fixture.input.checks as Record<string, unknown>[]),
    {
      name: 'idd-advisory-convergence',
      state: 'FAILURE',
      // #2034: after the glob waiver's own `createdAt` (`2026-05-12T00:00:00Z`
      // below) so the unrelated idd-security assertion below is not entangled
      // with the rerun-freshness gate this issue adds -- idd-advisory-convergence
      // itself still stays uncovered here regardless, via the precondition-closed
      // exclusion this test targets.
      completedAt: '2026-05-12T00:30:00Z',
    },
    {
      name: 'idd-security',
      state: 'FAILURE',
      completedAt: '2026-05-12T00:30:00Z',
    },
  ];
  const waivableCheckSelectors = [{ selector: 'idd-*', matchMode: 'glob' }];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-*',
    reason: 'blanket idd-* waiver covering multiple checks',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      branchRules,
      checks,
      comments: [
        ...fixture.input.comments,
        {
          id: 'glob-waiver-multi',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // Precondition closed -- idd-advisory-convergence must stay
      // uncovered, but idd-security must still be covered by the same
      // glob waiver entry.
      advisoryConvergenceHeadCommittedAt: '2026-05-11T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-11T23:00:00Z',
    },
  );

  const convergenceCheck = ciCheckByName(summary, 'idd-advisory-convergence');
  assert.equal(
    convergenceCheck?.coveredByWaiver,
    undefined,
    'idd-advisory-convergence stays uncovered while its precondition is closed',
  );
  const securityCheck = ciCheckByName(summary, 'idd-security');
  assert.equal(
    securityCheck?.coveredByWaiver,
    true,
    'an unrelated check matched by the same glob waiver must remain covered',
  );
});

test('#2021: idd-advisory-convergence waiver posted and the 24h deadline has passed is covered (unchanged coveredByWaiver behavior)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const waived = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'deadline-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // HEAD committed 25h before `now`: 1500 elapsed minutes >= the
      // 1440-minute default deadline -- the deadline HAS passed.
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-10T23:00:00Z',
    },
  );

  const precondition = (
    waived as { advisoryConvergenceWaiverPrecondition: Record<string, unknown> }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.elapsedMinutes, 1500);
  assert.equal(precondition.deadlinePassed, true);
  assert.equal(precondition.terminalUnavailable, false);
  assert.equal(precondition.open, true);

  const check = ciCheckByName(waived, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, true);
  assert.equal((waived.ci as Record<string, unknown>).status, 'success');
  assert.equal(
    (waived.ci as Record<string, unknown>).requiredChecksPassing,
    true,
  );
  const waivedGates = (waived.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(!waivedGates.includes('ci'));
  assert.deepEqual(waived.blockers, computePreMergeReadinessBlockers(waived));
});

// kurone-kito/idd-skill#3246 (E2 critique, C1 round 2): every other
// `edited`-bucket test in this file exercises `summarizeExternalCheckWaivers`
// directly (unit level) -- none asserted `coveredByWaiver` through the full
// `buildPreMergeReadinessSummary` pipeline the F2/F3 CI gate actually reads,
// unlike the sibling `advisory-convergence.mts` collector, which got exactly
// this negative-control end-to-end test
// (`tests/advisory-convergence-fake-provider.test.mts`, "C1 round 2"). Reuses
// the immediately preceding test's otherwise-open precondition (deadline
// passed) so this proves the edit-state check alone withholds coverage, not
// merely a closed precondition doing so incidentally.
test('#3246: a body-edited idd-advisory-convergence waiver never sets coveredByWaiver, even once the deadline has passed', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const waived = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'edited-deadline-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          // GitHub reports this waiver's body was edited after posting --
          // never trust evidence, regardless of how favorable every other
          // classification would otherwise be.
          lastEditedAt: '2026-05-12T00:05:00Z',
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // Same deadline-passed precondition as the preceding test, where an
      // unedited waiver DOES reach `coveredByWaiver: true`.
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
    },
  );

  const waiverEvidence = waived.waiverEvidence as {
    valid: unknown[];
    edited: { authorLogin: string; editState: string }[];
  };
  assert.equal(waiverEvidence.valid.length, 0);
  assert.equal(waiverEvidence.edited.length, 1);
  assert.equal(waiverEvidence.edited[0].authorLogin, 'kurone-kito');
  assert.equal(waiverEvidence.edited[0].editState, 'edited');

  const check = ciCheckByName(waived, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  // #3246 (E10 critique): pin the exact failed state, matching the
  // sibling tests this one mirrors, rather than the weaker `!== 'success'`
  // -- `withAdvisoryConvergenceRequiredCheck`'s COMPLETED/FAILURE check
  // makes `classifyCiChecks` deterministically report `failed`.
  assert.equal((waived.ci as Record<string, unknown>).status, 'failed');
  assert.equal(
    (waived.ci as Record<string, unknown>).requiredChecksPassing,
    false,
  );
  assert.deepEqual(waived.blockers, computePreMergeReadinessBlockers(waived));
});

test('#2021: idd-advisory-convergence waiver posted and terminal Copilot unavailability is proven is covered even before the deadline passes', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason:
      'Copilot review API confirmed unavailable; recovery cycles exhausted',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const waived = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'terminal-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      // The deadline has NOT passed (same 1h-before-now HEAD as the
      // still-blocked case above) -- only the terminal precondition is met.
      advisoryConvergenceHeadCommittedAt: '2026-05-11T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-11T23:00:00Z',
      copilotUnavailable: true,
    },
  );

  const precondition = (
    waived as { advisoryConvergenceWaiverPrecondition: Record<string, unknown> }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.deadlinePassed, false);
  assert.equal(precondition.terminalUnavailable, true);
  assert.equal(precondition.open, true);

  const check = ciCheckByName(waived, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, true);
  assert.equal((waived.ci as Record<string, unknown>).status, 'success');
  const waivedGates = (waived.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(!waivedGates.includes('ci'));
  // The dedicated copilot-terminal-unavailable blocker is also cleared by
  // the same waiver (#1570's pre-existing behavior, unaffected by #2021).
  assert.ok(!waivedGates.includes('copilot-terminal-unavailable'));
  assert.deepEqual(waived.blockers, computePreMergeReadinessBlockers(waived));
});

// #2353: a repository-scoped provider-outage declaration relieves the
// idd-advisory-convergence required check and the dedicated
// copilot-terminal-unavailable blocker the SAME way a direct maintainer
// waiver does (#2021/#1570 above), but via the caller-precomputed
// `advisoryConvergenceOutageRelieved` boolean instead of a posted waiver
// comment -- no `idd-external-check-waiver:` marker exists in either
// fixture below. Mirrors AC2: F2's blocker/disposition evidence must
// reflect the same declaration-based relief the CI check's own verdict
// (advisory-convergence.mts) reports for the same HEAD.
test('#2353: an active provider-outage declaration covers idd-advisory-convergence with no waiver marker posted (AC1/AC2)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];

  const relieved = buildPreMergeReadinessSummary(input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    waivableCheckSelectors,
    externalCheckWaiverMaxValidity: 'PT24H',
    copilotUnavailable: true,
    advisoryConvergenceOutageRelieved: true,
  });

  const precondition = (
    relieved as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.terminalUnavailable, true);
  assert.equal(precondition.open, true);

  const check = ciCheckByName(relieved, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, true);
  assert.equal((relieved.ci as Record<string, unknown>).status, 'success');
  assert.equal(advisoryWaitOf(relieved).copilotUnavailableWaived, true);
  const relievedGates = (relieved.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(!relievedGates.includes('ci'));
  assert.ok(!relievedGates.includes('copilot-terminal-unavailable'));
  assert.deepEqual(
    relieved.blockers,
    computePreMergeReadinessBlockers(relieved),
  );
});

test('#2353: advisoryConvergenceOutageRelieved is re-gated on the precondition being open (AC4 -- cheap insurance against a caller passing relief without proof)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];

  const blocked = buildPreMergeReadinessSummary(input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    waivableCheckSelectors,
    externalCheckWaiverMaxValidity: 'PT24H',
    // Neither opener is proven: copilotUnavailable is false and the
    // fixture's own headCommittedAt keeps the ordinary deadline open.
    copilotUnavailable: false,
    advisoryConvergenceOutageRelieved: true,
  });

  const precondition = (
    blocked as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.open, false);

  const check = ciCheckByName(blocked, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  assert.equal(advisoryWaitOf(blocked).copilotUnavailableWaived, false);
});

// Codex review (PR #2370, follow-up finding): the required check's live
// run must have completed AT OR AFTER the declaration's own `startedAt`
// -- a stale run that failed BEFORE the declaration's window opened was
// never actually rerun under the outage, and reporting it covered would
// diverge from GitHub's own required-check state (the same #2021 "ready
// but merge blocked" class one layer deeper).
test('#2353: advisoryConvergenceOutageRelievedSince withholds coverage from a stale pre-declaration run', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // withAdvisoryConvergenceRequiredCheck's injected check completes at
  // 2026-05-12T00:30:00Z -- anchor the declaration's own window AFTER
  // that moment, so the run predates it.
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];

  const stillBlocked = buildPreMergeReadinessSummary(input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    waivableCheckSelectors,
    externalCheckWaiverMaxValidity: 'PT24H',
    copilotUnavailable: true,
    advisoryConvergenceOutageRelieved: true,
    advisoryConvergenceOutageRelievedSince: '2026-05-13T00:00:00Z',
  });

  const check = ciCheckByName(stillBlocked, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  assert.notEqual(
    (stillBlocked.ci as Record<string, unknown>).status,
    'success',
  );
});

test('#2353: advisoryConvergenceOutageRelievedSince covers a run that completed after the declaration opened', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];

  const relieved = buildPreMergeReadinessSummary(input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    waivableCheckSelectors,
    externalCheckWaiverMaxValidity: 'PT24H',
    copilotUnavailable: true,
    advisoryConvergenceOutageRelieved: true,
    advisoryConvergenceOutageRelievedSince: '2026-05-12T00:00:00Z',
  });

  const check = ciCheckByName(relieved, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, true);
  assert.equal((relieved.ci as Record<string, unknown>).status, 'success');
});

// Codex review (PR #2370, second follow-up, round 4): a run that STARTED
// before the declaration's window opened but happened to COMPLETE after it
// must still be withheld -- it never observed the declaration during its
// own evaluation, even though `completedAt` alone would suggest freshness.
test('#2353: advisoryConvergenceOutageRelievedSince withholds coverage from a run that started before the declaration but completed after it', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (fixture.input.branchRules ?? []).map(
    (rule: { type?: string }) =>
      rule.type === 'required_status_checks'
        ? {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: 'lint' },
                { context: 'idd-advisory-convergence' },
              ],
            },
          }
        : rule,
  );
  const input = {
    ...fixture.input,
    branchRules,
    checks: [
      ...(fixture.input.checks ?? []),
      {
        name: 'idd-advisory-convergence',
        state: 'FAILURE',
        // Started before the declaration's window opens below
        // (2026-05-12T00:00:00Z) but finishes after it.
        startedAt: '2026-05-11T23:58:00Z',
        completedAt: '2026-05-12T00:05:00Z',
      },
    ],
  };
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];

  const stillBlocked = buildPreMergeReadinessSummary(input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    waivableCheckSelectors,
    externalCheckWaiverMaxValidity: 'PT24H',
    copilotUnavailable: true,
    advisoryConvergenceOutageRelieved: true,
    advisoryConvergenceOutageRelievedSince: '2026-05-12T00:00:00Z',
  });

  const check = ciCheckByName(stillBlocked, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  assert.notEqual(
    (stillBlocked.ci as Record<string, unknown>).status,
    'success',
  );
});

// #2046: a waiver that is otherwise valid, precondition-open, and
// configured-waivable must still never cover a check while
// ciGate.externalCheckWaivers.mode is not maintainer-authorized (schema
// default: disabled) -- mirroring advisory-convergence.mts's own mode
// guard. Before this fix, pre-merge-readiness.mjs never read `mode` at
// all, so a `waivable` list left over from a prior maintainer-authorized
// configuration (or copy-pasted from another repository's config without
// also copying `mode`) would report coveredByWaiver: true /
// advisoryConvergenceGenuinelyCovered: true for such a waiver, while
// advisory-convergence.mts's own required check would never honor it.
test('#2046: idd-advisory-convergence waiver posted with the deadline passed but mode not maintainer-authorized leaves the check blocked', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const blocked = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'mode-disabled-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      externalCheckWaiverMode: 'disabled',
      // HEAD committed 25h before `now`: the 24h deadline has already
      // passed, so the precondition is open -- isolating that mode
      // gating, not the precondition, is what withholds coverage here.
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-10T23:00:00Z',
    },
  );

  const precondition = (
    blocked as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.deadlinePassed, true);
  assert.equal(precondition.open, true);

  // The raw waiver evidence reports the marker as modeDisabled, not valid.
  const waiverEvidence = blocked.waiverEvidence as {
    valid: unknown[];
    modeDisabled: unknown[];
  };
  assert.equal(waiverEvidence.valid.length, 0);
  assert.equal(waiverEvidence.modeDisabled.length, 1);

  const check = ciCheckByName(blocked, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));
});

// #2046: the same precondition-open waiver, with mode correctly set to
// maintainer-authorized, still covers the check -- confirming the mode
// gate does not regress the intended-working configuration.
test('#2046: idd-advisory-convergence waiver posted with the deadline passed and mode maintainer-authorized still covers the check', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const covered = buildPreMergeReadinessSummary(
    {
      ...input,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'mode-enabled-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      externalCheckWaiverMode: 'maintainer-authorized',
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-10T23:00:00Z',
    },
  );

  const check = ciCheckByName(covered, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, true);
  assert.equal((covered.ci as Record<string, unknown>).status, 'success');
  const coveredGates = (covered.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(!coveredGates.includes('ci'));
});

// #2034: a valid, precondition-satisfied, mode-enabled waiver still never
// covers a check whose own live run last completed BEFORE the waiver became
// genuinely active -- the check was never actually re-run since, so
// reporting it covered would diverge from what the real required check (and
// GitHub's branch protection) still shows.
test('#2034: idd-advisory-convergence waiver posted, precondition open, but the check last completed before the waiver took effect stays blocked, evidence names the stale run', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const staleChecks = (input.checks ?? []).map((check) =>
    check.name === 'idd-advisory-convergence'
      ? { ...check, completedAt: '2026-05-11T23:30:00Z' }
      : check,
  );
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const blocked = buildPreMergeReadinessSummary(
    {
      ...input,
      checks: staleChecks,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'stale-run-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      externalCheckWaiverMode: 'maintainer-authorized',
      // Deadline opens at 2026-05-11T23:00:00Z (24h after HEAD committed);
      // the check's own live run last completed before both that moment
      // AND the waiver's own createdAt (2026-05-12T00:00:00Z).
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-10T23:00:00Z',
    },
  );

  const precondition = (
    blocked as {
      advisoryConvergenceWaiverPrecondition: Record<string, unknown>;
    }
  ).advisoryConvergenceWaiverPrecondition;
  assert.equal(precondition.open, true);

  const waiverEvidence = blocked.waiverEvidence as {
    valid: Record<string, unknown>[];
  };
  assert.equal(waiverEvidence.valid.length, 1);
  assert.equal(
    waiverEvidence.valid[0].checkSelector,
    'idd-advisory-convergence',
  );

  const check = ciCheckByName(blocked, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, undefined);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));
  const ciBlocker = (
    blocked.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.ok(ciBlocker, 'expected a ci blocker');
  assert.match(
    ciBlocker?.detail ?? '',
    /its live run last completed at "2026-05-11T23:30:00Z"/,
  );
});

// #2034: the same waiver covers the check once its live run completes AFTER
// the waiver became genuinely active -- confirming the freshness gate does
// not regress the intended-working, actually-rerun case.
test('#2034: the same idd-advisory-convergence waiver is covered once the check completes a fresh run after the waiver took effect', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const input = withAdvisoryConvergenceRequiredCheck(fixture);
  const freshChecks = (input.checks ?? []).map((check) =>
    check.name === 'idd-advisory-convergence'
      ? { ...check, completedAt: '2026-05-12T00:15:00Z' }
      : check,
  );
  const waivableCheckSelectors = [
    { selector: 'idd-advisory-convergence', matchMode: 'exact' },
  ];
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: fixture.options.expectedAgentId,
    claimId: fixture.options.expectedClaimId,
    headSha: fixture.input.prHeadSha,
    checkSelector: 'idd-advisory-convergence',
    reason: 'idd-advisory-convergence would not converge across 3 rounds',
    expiresAt: '2026-05-13T00:00:00Z',
    actor: 'kurone-kito',
  });

  const covered = buildPreMergeReadinessSummary(
    {
      ...input,
      checks: freshChecks,
      comments: [
        ...(input.comments ?? []),
        {
          id: 'fresh-run-waiver',
          author: { login: 'kurone-kito' },
          body: waiverBody,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      waivableCheckSelectors,
      externalCheckWaiverMaxValidity: 'PT24H',
      // kurone-kito/idd-skill#3250: the consume-time authority check always
      // runs; every waiver fixture in this block is authored by
      // 'kurone-kito', so an authorized resolver keeps these tests
      // exercising the SAME dimension (precondition/mode/staleness) they
      // did before this check existed.
      resolveWaiverAuthority: () => ({
        outcome: 'found' as const,
        roleName: 'admin',
      }),
      externalCheckWaiverMode: 'maintainer-authorized',
      advisoryConvergenceHeadCommittedAt: '2026-05-10T23:00:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-10T23:00:00Z',
    },
  );

  const check = ciCheckByName(covered, 'idd-advisory-convergence');
  assert.equal(check?.coveredByWaiver, true);
  assert.equal((covered.ci as Record<string, unknown>).status, 'success');
  const coveredGates = (covered.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(!coveredGates.includes('ci'));
});

// #1377: a masked-403-as-404 on the branch-protection or ruleset reads must
// block the ci gate with a specific, actionable detail instead of silently
// falling through to noRequiredChecksConfigured, even in the exact "all
// present runs are green and no required-check rule was found" shape that
// would otherwise vacuously pass (isPreMergeCiAllPassing's
// noRequiredChecksConfigured && presentRunConclusion === 'all-passing'
// branch).
test('buildPreMergeReadinessSummary blocks on the ci gate with a specific detail when protection reads are unreadable', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // Drop the `required_status_checks` rule so the (fallback-empty) reads
  // alone would otherwise report noRequiredChecksConfigured: true, matching
  // the "unprotected repo" shape this vulnerability is indistinguishable
  // from at the response level.
  const branchRules = (fixture.input.branchRules as { type: string }[]).filter(
    (rule) => rule.type !== 'required_status_checks',
  );

  const withoutOverride = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  assert.equal(
    (withoutOverride.ci as Record<string, unknown>).noRequiredChecksConfigured,
    true,
    'sanity check: dropping the rule alone reproduces the vacuous-pass shape',
  );
  assert.equal(withoutOverride.ready, true);

  const unreadable = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, protectionReadsUnreadable: true },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  assert.equal(
    (unreadable.ci as Record<string, unknown>).noRequiredChecksConfigured,
    false,
  );
  assert.equal(
    (unreadable.ci as Record<string, unknown>).protectionReadsUnreadable,
    true,
  );
  assert.deepEqual(
    unreadable.blockers,
    computePreMergeReadinessBlockers(unreadable),
  );
  const ciBlocker = (
    unreadable.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.equal(
    ciBlocker?.detail,
    'cannot determine required checks: protection/ruleset unreadable',
  );
  assert.equal(unreadable.ready, false);
});

// Issue #5739 (roadmap #5734): a plan 403 on the branch-protection reads (the
// repository's plan removed the server-side gate) is not a missing permission.
// With no declared list the ci gate holds with a sentence that names the plan
// limit, and every report says that no server-side gate exists.
test('buildPreMergeReadinessSummary names the plan limit in the ci blocker and reports serverSideGate false when no list is declared', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (fixture.input.branchRules as { type: string }[]).filter(
    (rule) => rule.type !== 'required_status_checks',
  );
  const planLimited = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, protectionReadsUnreadable: true },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      serverSideGate: false,
    },
  );
  const ci = planLimited.ci as Record<string, unknown>;
  assert.equal(ci.serverSideGate, false);
  assert.equal(ci.protectionReadsUnreadable, true);
  assert.equal(ci.noRequiredChecksConfigured, false);
  // The schema accepts the new optional field.
  assert.deepEqual(validate(planLimited, readinessSchema), []);
  assert.deepEqual(
    planLimited.blockers,
    computePreMergeReadinessBlockers(planLimited),
  );
  const ciBlocker = (
    planLimited.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.equal(
    ciBlocker?.detail,
    'cannot determine required checks: protection/ruleset reads are plan-limited (no server-side gate)',
  );
  assert.equal(planLimited.ready, false);

  // The same unreadable read without the plan-limit verdict keeps today's
  // sentence and reports no serverSideGate.
  const unreadable = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, protectionReadsUnreadable: true },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  assert.equal('serverSideGate' in (unreadable.ci as object), false);
  assert.equal(
    (unreadable.blockers as { gate: string; detail: string }[]).find(
      (blocker) => blocker.gate === 'ci',
    )?.detail,
    'cannot determine required checks: protection/ruleset unreadable',
  );
});

test('buildPreMergeReadinessSummary judges a plan-limited read from the declared list plus the readable required names', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // `lint` is readable and passing; `local/ci` is declared and passing too.
  const withList = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      checks: [
        ...(fixture.input.checks as unknown[]),
        {
          name: 'local/ci',
          state: 'SUCCESS',
          completedAt: '2026-05-11T23:58:00Z',
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      substituteRequiredCheckNames: ['local/ci'],
      serverSideGate: false,
    },
  );
  const ci = withList.ci as Record<string, unknown>;
  assert.deepEqual(ci.requiredCheckNames, ['lint', 'local/ci']);
  assert.equal(ci.status, 'success');
  assert.equal(ci.serverSideGate, false);
  assert.equal(ci.protectionReadsUnreadable, false);
  assert.ok(
    !(withList.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'ci',
    ),
  );

  // A declared name with no run keeps the gate closed, as a required check
  // with no run does today.
  const missing = buildPreMergeReadinessSummary(
    { ...fixture.input },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      substituteRequiredCheckNames: ['local/ci'],
      serverSideGate: false,
    },
  );
  const missingCi = missing.ci as Record<string, unknown>;
  assert.deepEqual(missingCi.missingRequiredCheckNames, ['local/ci']);
  assert.ok(
    (missing.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'ci',
    ),
  );
  assert.equal(missing.ready, false);

  // With nothing passed, the report carries no serverSideGate and the list is
  // not consulted: the same input as `withList` minus the options.
  const plain = buildPreMergeReadinessSummary(
    { ...fixture.input },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  assert.equal('serverSideGate' in (plain.ci as object), false);
  assert.deepEqual((plain.ci as Record<string, unknown>).requiredCheckNames, [
    'lint',
  ]);
});

// Issue #5739 (roadmap #5734): the collector recognizes a plan 403 on the
// branch-rules and branch-protection reads, through the real closures that
// `collectPreMergeReadiness` passes to `fetchGovernanceJson`.
const PLAN_403_TEXT =
  'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)';
const PLAN_READ_FAILURES: Record<string, string> = {
  plan: PLAN_403_TEXT,
  'rate-limit': 'gh: API rate limit exceeded for user ID 1. (HTTP 403)',
  permission: 'gh: Resource not accessible by integration (HTTP 403)',
  'server-error': 'gh: Internal Server Error (HTTP 500)',
};
type PlanReadKind =
  | 'ok'
  | 'plan'
  | 'not-found'
  | 'rate-limit'
  | 'permission'
  | 'server-error';

function collectWithPlanLimitedReads(options: {
  rules: PlanReadKind;
  protection: PlanReadKind;
  /** Adds a rule that points at ruleset 1, so a detail read happens. */
  rulesetDetail?: PlanReadKind;
  ciGate?: Record<string, unknown>;
  checks?: string[];
}) {
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-plan-limit-'));
  const originalCwd = process.cwd();
  try {
    // Hermetic, like the other fake-provider collector tests: no policy read
    // from this repository's own config.
    process.chdir(cwdRoot);
    const rule = {
      type: 'required_status_checks',
      ...(options.rulesetDetail ? { ruleset_id: 1 } : {}),
      parameters: { required_status_checks: [{ context: 'lint' }] },
    };
    const base = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: (options.checks ?? ['lint']).map((name) => ({
            __typename: 'CheckRun',
            name,
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            completedAt: '2026-08-01T00:00:00Z',
            workflowName: 'CI',
          })),
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      ...(options.rules === 'ok'
        ? { branchRules: { 'o/r/main': [rule] } }
        : {}),
      ...(options.protection === 'ok'
        ? { branchProtection: { 'o/r/main': {} } }
        : {}),
      reviewThreadsWithComments: { 42: [] },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
    });
    const port = {
      ...base,
      listBranchRules: (...args: Parameters<typeof base.listBranchRules>) => {
        if (options.rules in PLAN_READ_FAILURES) {
          throw ghHttpFailure(PLAN_READ_FAILURES[options.rules]);
        }
        return base.listBranchRules(...args);
      },
      getBranchProtection: (
        ...args: Parameters<typeof base.getBranchProtection>
      ) => {
        if (options.protection in PLAN_READ_FAILURES) {
          throw ghHttpFailure(PLAN_READ_FAILURES[options.protection]);
        }
        return base.getBranchProtection(...args);
      },
      getRepositoryRulesetDetail: (path: string) => {
        if (
          options.rulesetDetail &&
          options.rulesetDetail in PLAN_READ_FAILURES
        ) {
          throw ghHttpFailure(PLAN_READ_FAILURES[options.rulesetDetail]);
        }
        return options.rulesetDetail === 'ok'
          ? { outcome: 'ok' as const, value: { id: 1, rules: [] } }
          : base.getRepositoryRulesetDetail(path);
      },
    };
    return collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      () => port,
      () => ({ ciGate: options.ciGate ?? {} }) as never,
    );
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
}

const ghHttpFailure = (text: string) =>
  Object.assign(new Error('Command failed'), { status: 1, stderr: text });

function ciOf(report: object) {
  return (report as { ci: Record<string, unknown> }).ci;
}
function ciBlockerDetail(report: object) {
  return (
    report as { blockers: { gate: string; detail: string }[] }
  ).blockers.find((blocker) => blocker.gate === 'ci')?.detail;
}

test('collectPreMergeReadiness: a plan 403 with no declared list holds with the plan-limit sentence and serverSideGate false', () => {
  for (const [rules, protection] of [
    ['plan', 'plan'],
    ['plan', 'ok'],
    ['ok', 'plan'],
  ] as const) {
    const report = collectWithPlanLimitedReads({ rules, protection });
    assert.equal(report.ready, false, `${rules}/${protection}`);
    assert.equal(ciOf(report).serverSideGate, false);
    assert.equal(ciOf(report).protectionReadsUnreadable, true);
    assert.equal(ciOf(report).noRequiredChecksConfigured, false);
    assert.equal(
      ciBlockerDetail(report),
      'cannot determine required checks: protection/ruleset reads are plan-limited (no server-side gate)',
    );
  }
});

test('collectPreMergeReadiness: a plan 403 with a declared list judges from the list plus the readable names', () => {
  const ciGate = { substituteRequiredChecks: ['local/ci'] };
  const passing = collectWithPlanLimitedReads({
    rules: 'ok',
    protection: 'plan',
    ciGate,
    checks: ['lint', 'local/ci'],
  });
  assert.equal(ciOf(passing).serverSideGate, false);
  assert.equal(ciOf(passing).protectionReadsUnreadable, false);
  assert.deepEqual(ciOf(passing).requiredCheckNames, ['lint', 'local/ci']);
  assert.equal(ciOf(passing).status, 'success');
  assert.equal(ciBlockerDetail(passing), undefined);

  const listOnly = collectWithPlanLimitedReads({
    rules: 'plan',
    protection: 'plan',
    ciGate,
    checks: ['local/ci'],
  });
  assert.deepEqual(ciOf(listOnly).requiredCheckNames, ['local/ci']);
  assert.equal(ciOf(listOnly).status, 'success');
  assert.equal(ciBlockerDetail(listOnly), undefined);

  // A declared name with no run is `missing`, as a required check with no run.
  const missing = collectWithPlanLimitedReads({
    rules: 'plan',
    protection: 'plan',
    ciGate,
    checks: ['lint'],
  });
  assert.deepEqual(ciOf(missing).missingRequiredCheckNames, ['local/ci']);
  assert.equal(missing.ready, false);
});

test('collectPreMergeReadiness: an untrusted 404 beside a plan 403 stays unreadable and drops serverSideGate, in either order', () => {
  for (const ciGate of [{}, { substituteRequiredChecks: ['local/ci'] }]) {
    for (const [rules, protection] of [
      ['plan', 'not-found'],
      ['not-found', 'plan'],
    ] as const) {
      const report = collectWithPlanLimitedReads({ rules, protection, ciGate });
      assert.equal(report.ready, false);
      assert.equal(ciOf(report).protectionReadsUnreadable, true);
      assert.equal('serverSideGate' in ciOf(report), false);
      assert.equal(
        ciBlockerDetail(report),
        'cannot determine required checks: protection/ruleset unreadable',
      );
    }
  }
});

test('collectPreMergeReadiness: an untrusted 404 on a ruleset detail read beside a plan 403 drops serverSideGate only', () => {
  const report = collectWithPlanLimitedReads({
    rules: 'ok',
    protection: 'plan',
    rulesetDetail: 'not-found',
    ciGate: { substituteRequiredChecks: ['local/ci'] },
    checks: ['lint', 'local/ci'],
  });
  assert.equal('serverSideGate' in ciOf(report), false);
  assert.equal(ciOf(report).protectionReadsUnreadable, false);
  assert.equal(ciOf(report).status, 'success');
});

test('collectPreMergeReadiness: any other failure still ends the helper, also beside a plan 403 and on a ruleset detail read', () => {
  for (const other of ['rate-limit', 'permission', 'server-error'] as const) {
    for (const [rules, protection] of [
      [other, 'ok'],
      ['ok', other],
      [other, 'plan'],
      ['plan', other],
    ] as const) {
      assert.throws(
        () => collectWithPlanLimitedReads({ rules, protection }),
        (error: unknown) =>
          (error as { stderr?: string }).stderr === PLAN_READ_FAILURES[other],
        `${rules}/${protection}`,
      );
    }
  }
  // A plan 403 on a ruleset detail read is not recognized: it ends the helper.
  assert.throws(
    () =>
      collectWithPlanLimitedReads({
        rules: 'ok',
        protection: 'ok',
        rulesetDetail: 'plan',
      }),
    (error: unknown) =>
      String((error as { stderr?: unknown }).stderr).includes(
        'Upgrade to GitHub Pro',
      ),
  );
});

test('collectPreMergeReadiness: with every read readable the declared list is ignored and serverSideGate is absent', () => {
  const report = collectWithPlanLimitedReads({
    rules: 'ok',
    protection: 'ok',
    ciGate: { substituteRequiredChecks: ['local/ci'] },
  });
  assert.deepEqual(ciOf(report).requiredCheckNames, ['lint']);
  assert.equal('serverSideGate' in ciOf(report), false);
  assert.equal(ciOf(report).protectionReadsUnreadable, false);
});

test('fetchGovernanceJson called with its default arguments still rethrows a plan 403', () => {
  const planError = ghHttpFailure(PLAN_403_TEXT);
  assert.throws(
    () =>
      fetchGovernanceJson(
        'repos/o/r/rules/branches/main',
        true,
        false,
        [],
        () => {
          throw planError;
        },
      ),
    (error: unknown) => error === planError,
  );
});

// #1689: a required check whose ruleset entry carries an `app_id` (source-
// pinned) must block the ci gate with a detail naming that specific cause
// -- not the generic "CI is not all-passing" message -- and the
// `ciGate.trustSourcePinnedRequiredChecks` opt-in must clear it once the
// operator has verified the pinned integration out-of-band.
test('buildPreMergeReadinessSummary blocks on the ci gate with a specific detail when a required check is source-pinned, and the opt-in clears it', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (
    fixture.input.branchRules as Record<string, unknown>[]
  ).map((rule) =>
    rule.type === 'required_status_checks'
      ? {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [{ context: 'lint', app_id: 1 }],
          },
        }
      : rule,
  );

  const pinned = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  assert.equal((pinned.ci as Record<string, unknown>).status, 'unknown');
  assert.deepEqual(
    (pinned.ci as Record<string, unknown>).sourcePinnedRequiredCheckNames,
    ['lint'],
  );
  assert.deepEqual(pinned.blockers, computePreMergeReadinessBlockers(pinned));
  const ciBlocker = (
    pinned.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.equal(
    ciBlocker?.detail,
    'required check lint is source-pinned; producer verification unavailable (set ciGate.trustSourcePinnedRequiredChecks to opt in once the pinned integration is verified)',
  );
  assert.equal(pinned.ready, false);

  const trusted = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      trustSourcePinnedRequiredChecks: true,
    },
  );
  assert.equal((trusted.ci as Record<string, unknown>).status, 'success');
  assert.deepEqual(
    (trusted.ci as Record<string, unknown>).sourcePinnedRequiredCheckNames,
    [],
  );
  assert.deepEqual(trusted.blockers, computePreMergeReadinessBlockers(trusted));
  assert.equal(trusted.ready, true);
});

// #1689: an unresolvable pinned source (a ruleset `workflows` rule with no
// enumerable check name) coexisting with a separate, named-and-unpinned
// required check must still name the source-pinned cause in the ci blocker
// detail -- not fall through to the generic "CI is not all-passing"
// message -- and the opt-in must not clear it (there is no check name to
// correlate the pinning with a live run).
test('buildPreMergeReadinessSummary blocks on the ci gate with a specific detail for an unresolvable mixed source-pinned requirement, and the opt-in does not clear it', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = [
    ...(fixture.input.branchRules as Record<string, unknown>[]),
    {
      type: 'workflows',
      parameters: {
        workflows: [{ repository_id: 1, path: '.github/workflows/ci.yml' }],
      },
    },
  ];

  const pinned = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  assert.equal((pinned.ci as Record<string, unknown>).status, 'unknown');
  assert.deepEqual(
    (pinned.ci as Record<string, unknown>).sourcePinnedRequiredCheckNames,
    [],
  );
  assert.equal(
    (pinned.ci as Record<string, unknown>).sourcePinnedUnresolved,
    true,
  );
  assert.deepEqual(pinned.blockers, computePreMergeReadinessBlockers(pinned));
  const ciBlocker = (
    pinned.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.equal(
    ciBlocker?.detail,
    'an unresolvable source-pinned required-check requirement is in force (e.g. a ruleset `workflows` rule); producer verification unavailable, and this cause is never covered by the ciGate.trustSourcePinnedRequiredChecks opt-in',
  );
  assert.equal(pinned.ready, false);

  const trusted = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      trustSourcePinnedRequiredChecks: true,
    },
  );
  assert.equal((trusted.ci as Record<string, unknown>).status, 'unknown');
  assert.equal(
    (trusted.ci as Record<string, unknown>).sourcePinnedUnresolved,
    true,
  );
  assert.deepEqual(trusted.blockers, computePreMergeReadinessBlockers(trusted));
  assert.equal(trusted.ready, false);
});

// kurone-kito/idd-skill#2919 (round 4 -- Codex review on PR #2921, P2): the
// identity-unresolved cause for ONE required check must never silently
// suppress the generic status detail when a SEPARATE, unrelated required
// check is genuinely failing -- an operator reading only "idd-advisory-
// convergence has an unresolved identity" would retry expecting that alone
// to unblock the gate, when the unrelated `lint` failure would still block
// a clean retry.
test('buildPreMergeReadinessSummary names BOTH the identity-unresolved cause and a separate concurrent CI failure, never hiding one behind the other', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = [
    ...(fixture.input.branchRules as Record<string, unknown>[]).map((rule) =>
      rule.type === 'required_status_checks'
        ? {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: 'lint' },
                { context: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR },
              ],
            },
          }
        : rule,
    ),
  ];
  const checks = [
    // The unrelated required check genuinely FAILS -- a concurrent cause
    // independent of the identity-unresolved one below.
    { name: 'lint', state: 'FAILURE', completedAt: '2026-05-11T23:57:00Z' },
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:57:00Z',
      type: 'check-run',
      workflowName: 'IDD advisory-convergence gate',
    },
  ];

  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, checks },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      advisoryConvergenceIdentityUnresolved: true,
    },
  );
  assert.deepEqual(
    (summary.ci as Record<string, unknown>)
      .identityUnresolvedRequiredCheckNames,
    [DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR],
  );
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  const ciBlocker = (
    summary.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.match(
    ciBlocker?.detail ?? '',
    /unresolved workflow-file producer identity/,
  );
  assert.match(ciBlocker?.detail ?? '', /CI is not all-passing/);
  assert.equal(summary.ready, false);
});

// kurone-kito/idd-skill#2919 (round 5 -- advisor review): the NEGATIVE
// case of the test above -- when the OTHER required check genuinely
// PASSES (its dedup-selected latest instance is SUCCESS, even though an
// older same-name FAILURE instance is listed AFTER it in the raw checks
// array), the blocker detail must name ONLY the identity-unresolved
// cause, never spuriously append the generic "CI is not all-passing"
// suffix. Guards the exact bug a naive per-check-name Map reconstruction
// (keyed by name, "last one in array order wins") would introduce.
test('buildPreMergeReadinessSummary does not spuriously append a generic detail when the only other required check is passing despite an out-of-order older FAILURE sibling', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = [
    ...(fixture.input.branchRules as Record<string, unknown>[]).map((rule) =>
      rule.type === 'required_status_checks'
        ? {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: 'lint' },
                { context: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR },
              ],
            },
          }
        : rule,
    ),
  ];
  const checks = [
    // Newer SUCCESS listed FIRST, older FAILURE listed SECOND -- the
    // dedup-selected "latest" instance is the SUCCESS.
    { name: 'lint', state: 'SUCCESS', completedAt: '2026-05-11T23:59:00Z' },
    { name: 'lint', state: 'FAILURE', completedAt: '2026-05-11T23:50:00Z' },
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:57:00Z',
      type: 'check-run',
      workflowName: 'IDD advisory-convergence gate',
    },
  ];

  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, checks },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      advisoryConvergenceIdentityUnresolved: true,
    },
  );
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  const ciBlocker = (
    summary.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.match(
    ciBlocker?.detail ?? '',
    /unresolved workflow-file producer identity/,
  );
  assert.doesNotMatch(ciBlocker?.detail ?? '', /CI is not all-passing/);
});

// kurone-kito/idd-skill#3256 (#2764 Phase 2): the `advisoryConvergenceNonTargetEventOnly`
// option mirrors `advisoryConvergenceIdentityUnresolved`'s own
// success-to-unknown downgrade shape, but is a DISTINCT cause reported
// under its own field/detail text -- the producer identity resolved
// cleanly here, only the triggering event disqualified the pass.
test('buildPreMergeReadinessSummary downgrades an otherwise-passing idd-advisory-convergence check to unknown when advisoryConvergenceNonTargetEventOnly is set, naming the cause explicitly', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = [
    ...(fixture.input.branchRules as Record<string, unknown>[]).map((rule) =>
      rule.type === 'required_status_checks'
        ? {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR },
              ],
            },
          }
        : rule,
    ),
  ];
  const checks = [
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:57:00Z',
      type: 'check-run',
      workflowName: 'IDD advisory-convergence gate',
    },
  ];

  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, checks },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      advisoryConvergenceNonTargetEventOnly: true,
    },
  );
  assert.equal((summary.ci as Record<string, unknown>).status, 'unknown');
  assert.deepEqual(
    (summary.ci as Record<string, unknown>).nonTargetEventRequiredCheckNames,
    [DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR],
  );
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  const ciBlocker = (
    summary.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'ci');
  assert.match(
    ciBlocker?.detail ?? '',
    /no `pull_request_target`-triggered pass/,
  );
  assert.doesNotMatch(ciBlocker?.detail ?? '', /CI is not all-passing/);
  assert.equal(summary.ready, false);
});

// kurone-kito/idd-skill#3256: the downgrade only ever narrows a `'success'`
// status -- it must never mask a genuinely FAILING check, matching "an
// instance from any other event can still block, but it never satisfies
// the check" from the issue's own Proposed change.
test('buildPreMergeReadinessSummary never downgrades an already-failing idd-advisory-convergence check when advisoryConvergenceNonTargetEventOnly is set', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = [
    ...(fixture.input.branchRules as Record<string, unknown>[]).map((rule) =>
      rule.type === 'required_status_checks'
        ? {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR },
              ],
            },
          }
        : rule,
    ),
  ];
  const checks = [
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'FAILURE',
      completedAt: '2026-05-11T23:57:00Z',
      type: 'check-run',
      workflowName: 'IDD advisory-convergence gate',
    },
  ];

  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, branchRules, checks },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      advisoryConvergenceNonTargetEventOnly: true,
    },
  );
  assert.equal((summary.ci as Record<string, unknown>).status, 'failed');
  // The cause is still NAMED (mirrors `identityUnresolvedRequiredCheckNames`'s
  // own "computed independently of status" precedent) even though it never
  // narrowed `status` itself, which was already non-success.
  assert.deepEqual(
    (summary.ci as Record<string, unknown>).nonTargetEventRequiredCheckNames,
    [DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR],
  );
  assert.equal(summary.ready, false);
});

// #1380: a masked-403-as-404 on a codeowner-requiring ruleset's *detail*
// read must block the required-reviews gate with a specific, actionable
// detail (mirroring #1377's ci-gate detail above) instead of the generic
// status dump, when that unreadable ruleset is why the gate cannot resolve.
test('buildPreMergeReadinessSummary blocks on the required-reviews gate with a specific detail when the ruleset bypass detail is unreadable', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // The PR author is the sole codeowner (no non-author eligible codeowner,
  // no actual codeowner approval yet, and the aggregate reviewDecision is
  // not APPROVED), and the one codeowner-requiring rule references a
  // ruleset whose detail read was masked-404 and dropped.
  const branchRules = (
    fixture.input.branchRules as Record<string, unknown>[]
  ).map((rule) =>
    rule.type === 'pull_request' ? { ...rule, ruleset_id: 1 } : rule,
  );
  const baseInput = {
    ...fixture.input,
    branchRules,
    branchRulesets: [],
    reviewDecision: '',
    codeownersText: '* @contributor\n',
    reviews: [],
  };

  const withoutOverride = buildPreMergeReadinessSummary(baseInput, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });
  const reviewerStatesWithout = withoutOverride.reviewerStates as Record<
    string,
    unknown
  >;
  const selfApprovalWithout =
    reviewerStatesWithout.codeownerSelfApproval as Record<string, unknown>;
  assert.equal(selfApprovalWithout.status, 'deadlock');
  assert.equal(selfApprovalWithout.rulesetBypassUnreadable, false);

  const unreadable = buildPreMergeReadinessSummary(
    { ...baseInput, branchRulesetsUnreadable: true },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  const reviewerStates = unreadable.reviewerStates as Record<string, unknown>;
  const selfApproval = reviewerStates.codeownerSelfApproval as Record<
    string,
    unknown
  >;
  assert.equal(selfApproval.status, 'possible_deadlock');
  assert.equal(selfApproval.rulesetBypassUnreadable, true);
  assert.deepEqual(
    unreadable.blockers,
    computePreMergeReadinessBlockers(unreadable),
  );
  const reviewBlocker = (
    unreadable.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'required-reviews');
  assert.equal(
    reviewBlocker?.detail,
    'cannot determine CODEOWNER ruleset bypass: ruleset detail unreadable',
  );
  assert.equal(unreadable.ready, false);
});

// #1380: `rulesetBypassUnreadable` lives on `base` in
// `summarizeCodeownerSelfApproval` and is therefore present on *every*
// returned branch, not just the one that names it as the reason. When some
// other escape path resolves first (here: an ambiguous team-only CODEOWNERS
// entry, unrelated to ruleset bypass), the required-reviews blocker detail
// must report the *actual* blocking cause instead of the unreadable-ruleset
// message, even though the ruleset detail genuinely was unreadable too.
test('buildPreMergeReadinessSummary reports the real blocking cause, not the unreadable-ruleset message, when a different codeowner escape path resolves first', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (
    fixture.input.branchRules as Record<string, unknown>[]
  ).map((rule) =>
    rule.type === 'pull_request' ? { ...rule, ruleset_id: 1 } : rule,
  );
  const unreadable = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      branchRules,
      branchRulesets: [],
      branchRulesetsUnreadable: true,
      reviewDecision: '',
      // Team-only CODEOWNERS entry: no direct codeowner user at all, so the
      // team-ambiguous escape path resolves before the sole-direct-codeowner
      // (ruleset-bypass-unreadable) branch is ever reached.
      codeownersText: '* @org/team\n',
      reviews: [],
    },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  const reviewerStates = unreadable.reviewerStates as Record<string, unknown>;
  const selfApproval = reviewerStates.codeownerSelfApproval as Record<
    string,
    unknown
  >;
  assert.equal(selfApproval.status, 'possible_deadlock');
  assert.equal(selfApproval.reason, 'team-codeowner-ambiguous');
  // The underlying fetch genuinely was unreadable -- this field must still
  // reflect that -- but it must not drive the blocker message below.
  assert.equal(selfApproval.rulesetBypassUnreadable, true);
  assert.deepEqual(
    unreadable.blockers,
    computePreMergeReadinessBlockers(unreadable),
  );
  const reviewBlocker = (
    unreadable.blockers as { gate: string; detail: string }[]
  ).find((blocker) => blocker.gate === 'required-reviews');
  assert.match(
    reviewBlocker?.detail ?? '',
    /codeownerSelfApproval\.status="possible_deadlock"/,
  );
  assert.doesNotMatch(reviewBlocker?.detail ?? '', /ruleset detail unreadable/);
});

// #1513: branch-currency (up-to-date-head) evidence and gate.
test('summarizeBranchCurrency: a ruleset strict_required_status_checks_policy resolves requiresUpToDateHead via "ruleset"', () => {
  const result = summarizeBranchCurrency(
    [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: 'lint' }],
        },
      },
    ],
    {},
    { mergeStateStatus: 'behind', mergeable: 'mergeable' },
  );
  assert.equal(result.requiresUpToDateHead, true);
  assert.equal(result.requiresUpToDateHeadSource, 'ruleset');
  // Raw GitHub enum values are normalized to uppercase.
  assert.equal(result.mergeStateStatus, 'BEHIND');
  assert.equal(result.mergeable, 'MERGEABLE');
});

// #1513 (Copilot/Codex review on PR #1538): GitHub's ruleset docs state
// strict_required_status_checks_policy "will not take effect unless at
// least one status check is enabled" -- an empty required-check list must
// not resolve requiresUpToDateHead via the ruleset path even when the
// strict flag itself is true, or a BEHIND PR under that empty-check
// ruleset would be falsely blocked when GitHub would actually allow it.
test('summarizeBranchCurrency: a ruleset strict flag with an EMPTY required-check list does not set requiresUpToDateHead', () => {
  const result = summarizeBranchCurrency(
    [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [],
        },
      },
    ],
    {},
    { protectionReadsUnreadable: false },
  );
  assert.equal(result.requiresUpToDateHead, false);
  assert.equal(result.requiresUpToDateHeadSource, 'none');
});

test('summarizeBranchCurrency: classic protection required_status_checks.strict resolves via "classic-protection"', () => {
  const result = summarizeBranchCurrency(
    [],
    { required_status_checks: { strict: true } },
    {},
  );
  assert.equal(result.requiresUpToDateHead, true);
  assert.equal(result.requiresUpToDateHeadSource, 'classic-protection');
});

test('summarizeBranchCurrency: a readable "no rule found" resolves requiresUpToDateHead to false, source "none"', () => {
  const result = summarizeBranchCurrency(
    [{ type: 'required_status_checks', parameters: {} }],
    { required_status_checks: {} },
    { protectionReadsUnreadable: false },
  );
  assert.equal(result.requiresUpToDateHead, false);
  assert.equal(result.requiresUpToDateHeadSource, 'none');
});

test('summarizeBranchCurrency: an unreadable protection/ruleset read fails closed to requiresUpToDateHead=true', () => {
  const result = summarizeBranchCurrency(
    [],
    {},
    {
      protectionReadsUnreadable: true,
    },
  );
  assert.equal(result.requiresUpToDateHead, true);
  assert.equal(result.requiresUpToDateHeadSource, 'unreadable-fail-closed');
});

test('summarizeBranchCurrency: a non-boolean strict-flag value is never coerced true (strict === true check)', () => {
  const result = summarizeBranchCurrency(
    [
      {
        type: 'required_status_checks',
        parameters: { strict_required_status_checks_policy: 'true' },
      },
    ],
    { required_status_checks: { strict: 1 } },
    { protectionReadsUnreadable: false },
  );
  assert.equal(result.requiresUpToDateHead, false);
  assert.equal(result.requiresUpToDateHeadSource, 'none');
});

// End-to-end regression, confirmed-ruleset path: this repository's own live
// `main` (verified via `gh api repos/kurone-kito/idd-skill/rules/branches/main`)
// resolves via this exact branch -- a readable ruleset carrying
// `strict_required_status_checks_policy: true` -- not the unreadable-fail-closed
// path below. Covering both end to end (not just summarizeBranchCurrency in
// isolation) guards against a wiring slip where branchRules/mergeStateStatus
// never actually reach summarizeBranchCurrency inside buildPreMergeReadinessSummary.
test('buildPreMergeReadinessSummary: a confirmed ruleset requirement + live BEHIND blocks on branch-currency', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (
    fixture.input.branchRules as Record<string, unknown>[]
  ).map((rule) =>
    rule.type === 'required_status_checks'
      ? {
          ...rule,
          parameters: {
            ...(rule.parameters as Record<string, unknown>),
            strict_required_status_checks_policy: true,
          },
        }
      : rule,
  );
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      branchRules,
      mergeStateStatus: 'BEHIND',
      mergeable: 'MERGEABLE',
    },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  const branchCurrency = summary.branchCurrency as Record<string, unknown>;
  assert.equal(branchCurrency.requiresUpToDateHead, true);
  assert.equal(branchCurrency.requiresUpToDateHeadSource, 'ruleset');
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  assert.deepEqual(
    (summary.blockers as { gate: string }[]).map((b) => b.gate),
    ['branch-currency'],
  );
  assert.equal(summary.ready, false);
});

// End-to-end regression, unreadable-fail-closed path: this is the exact
// field-evidence shape from the issue -- `mergeStateStatus: BEHIND`,
// `mergeable: MERGEABLE`, and a protection/ruleset read that could not be
// confirmed at all (not merely a rule that was read but found absent).
test('buildPreMergeReadinessSummary: BEHIND + unreadable protection/ruleset reads fails closed to a branch-currency blocker', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const branchRules = (fixture.input.branchRules as { type: string }[]).filter(
    (rule) => rule.type !== 'required_status_checks',
  );
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      branchRules,
      protectionReadsUnreadable: true,
      mergeStateStatus: 'BEHIND',
      mergeable: 'MERGEABLE',
    },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  const branchCurrency = summary.branchCurrency as Record<string, unknown>;
  assert.equal(branchCurrency.requiresUpToDateHead, true);
  assert.equal(
    branchCurrency.requiresUpToDateHeadSource,
    'unreadable-fail-closed',
  );
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  const blockerGates = (summary.blockers as { gate: string }[]).map(
    (b) => b.gate,
  );
  assert.ok(blockerGates.includes('branch-currency'));
  assert.equal(summary.ready, false);
});

test('buildPreMergeReadinessSummary: BEHIND with no up-to-date-head requirement does not block on branch-currency', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      mergeStateStatus: 'BEHIND',
      mergeable: 'MERGEABLE',
    },
    { ...fixture.options, includeDispositionEvidence: true },
  );
  const branchCurrency = summary.branchCurrency as Record<string, unknown>;
  assert.equal(branchCurrency.requiresUpToDateHead, false);
  const blockerGates = (summary.blockers as { gate: string }[]).map(
    (b) => b.gate,
  );
  assert.ok(!blockerGates.includes('branch-currency'));
});

test('a trusted machine-disposition clears the notice/summary in both merge gates without promoting the author to a global IDD agent (#1182)', () => {
  const opts = {
    trustedMarkerLogins: ['kurone-kito'],
    advisoryBotLogins: ['coderabbitai[bot]'],
    prAuthorLogin: 'pr-author',
  };
  // Distinct, REAL advisory stickies — a CodeRabbit summary walkthrough and a
  // CodeRabbit rate-limit non-review notice — and their matching machine
  // dispositions.
  const summarySticky = (id: number, at = '2026-07-01T11:00:00Z') => ({
    id,
    createdAt: at,
    body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n\n## Walkthrough',
    author: { login: 'coderabbitai[bot]' },
  });
  const noticeSticky = (id: number, at = '2026-07-01T11:00:00Z') => ({
    id,
    createdAt: at,
    body: '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
    author: { login: 'coderabbitai[bot]' },
  });
  const summaryDisp = (
    author: string,
    at = '2026-07-01T12:00:00Z',
    lastEditedAt: string | null = null,
  ) => ({
    id: 10,
    createdAt: at,
    body: '**Accepted** — coderabbitai[bot] summary walkthrough; no action required',
    author: { login: author },
    lastEditedAt,
  });
  const noticeDisp = (
    author: string,
    at = '2026-07-01T12:00:00Z',
    lastEditedAt: string | null = null,
  ) => ({
    id: 11,
    createdAt: at,
    body: '**Rejected** — coderabbitai[bot] did not review HEAD abc (rate limited); this is not a completed review',
    author: { login: author },
    lastEditedAt,
  });
  const human = (id: number, body: string, at: string) => ({
    id,
    createdAt: at,
    body,
    author: { login: 'some-human' },
  });
  const proceeds = (comments: unknown[]) =>
    summarizeDispositionEvidenceForGate(
      { comments: comments as never, threads: [] },
      opts,
    ).route === 'proceed';
  const unreplied = (comments: unknown[]) =>
    summarizeRegularCommentsForGate(comments as never, opts).count;

  // Core #1182: a trusted-marker actor's machine disposition — notice OR summary
  // — is honored per item in BOTH gates even without iddAgentLogins. Each is
  // matched to the sticky OF THE SAME TYPE.
  assert.equal(proceeds([summarySticky(1), summaryDisp('kurone-kito')]), true);
  assert.equal(unreplied([summarySticky(1), summaryDisp('kurone-kito')]), 0);
  assert.equal(proceeds([noticeSticky(1), noticeDisp('kurone-kito')]), true);
  assert.equal(unreplied([noticeSticky(1), noticeDisp('kurone-kito')]), 0);

  // Fail-open guard (the disposition never joins the generic pool): a trusted
  // disposition whose sticky is absent must NOT clear an unrelated human comment.
  const olderHuman = human(
    2,
    'Please fix this before merge.',
    '2026-07-01T10:00:00Z',
  );
  assert.equal(proceeds([olderHuman, summaryDisp('kurone-kito')]), false);
  assert.equal(proceeds([olderHuman, noticeDisp('kurone-kito')]), false);

  // Type-matched: a notice disposition must NOT clear a summary sticky, and a
  // summary disposition must NOT clear a notice sticky (the paths are disjoint).
  assert.equal(proceeds([summarySticky(1), noticeDisp('kurone-kito')]), false);
  assert.equal(unreplied([summarySticky(1), noticeDisp('kurone-kito')]), 1);
  assert.equal(proceeds([noticeSticky(1), summaryDisp('kurone-kito')]), false);

  // 1:1 consumption: two summary stickies and one disposition leave one blocking.
  const twoSummaries = [
    summarySticky(1, '2026-07-01T11:00:00Z'),
    summarySticky(2, '2026-07-01T11:30:00Z'),
    summaryDisp('kurone-kito'),
  ];
  assert.equal(proceeds(twoSummaries), false);
  assert.equal(unreplied(twoSummaries), 1);

  // #3249: an EDITED (or edit-state-unresolved) trusted machine disposition
  // must never clear a sticky either -- editing it after posting could
  // otherwise let a stale acceptance re-satisfy the gate in place.
  const editedSummaryDisp = summaryDisp(
    'kurone-kito',
    '2026-07-01T12:00:00Z',
    '2026-07-01T12:30:00Z',
  );
  assert.equal(proceeds([summarySticky(1), editedSummaryDisp]), false);
  const editedNoticeDisp = noticeDisp(
    'kurone-kito',
    '2026-07-01T12:00:00Z',
    '2026-07-01T12:30:00Z',
  );
  assert.equal(proceeds([noticeSticky(1), editedNoticeDisp]), false);
  // The minimized shape (`lastEditedAt: null`) is still honored (control case
  // for the two edited assertions above).
  assert.equal(proceeds([summarySticky(1), summaryDisp('kurone-kito')]), true);

  // #1122 stale-summary guard: a summary sticky EDITED after the disposition
  // (its `updatedAt` post-dates the `**Accepted**`) is not cleared by that stale
  // acceptance — a finding folded into the newer summary body must still block.
  const editedSummary = {
    id: 20,
    createdAt: '2026-07-01T11:00:00Z',
    updatedAt: '2026-07-01T13:00:00Z',
    body: '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n\n## Walkthrough (revised)',
    author: { login: 'coderabbitai[bot]' },
  };
  const staleAccepted = [
    editedSummary,
    summaryDisp('kurone-kito', '2026-07-01T12:00:00Z'),
  ];
  assert.equal(proceeds(staleAccepted), false);
  assert.equal(unreplied(staleAccepted), 1);
  // A non-review notice, by contrast, carries its disposition forward across a
  // later re-post (the #1018 carry-forward is intentionally time-agnostic).
  const repostedNotice = {
    id: 21,
    createdAt: '2026-07-01T11:00:00Z',
    updatedAt: '2026-07-01T13:00:00Z',
    body: '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
    author: { login: 'coderabbitai[bot]' },
  };
  assert.equal(
    proceeds([
      repostedNotice,
      noticeDisp('kurone-kito', '2026-07-01T12:00:00Z'),
    ]),
    true,
  );

  // A cleared sticky does not clear an unrelated still-unaddressed human comment.
  const summaryPlusHuman = [
    human(3, 'Rename this variable.', '2026-07-01T10:00:00Z'),
    summarySticky(1),
    summaryDisp('kurone-kito'),
  ];
  assert.equal(proceeds(summaryPlusHuman), false);
  assert.equal(
    summarizeDispositionEvidenceForGate(
      { comments: summaryPlusHuman as never, threads: [] },
      opts,
    ).blockingCount,
    1,
  );

  // Scoped, NOT a global identity: the disposition author is never promoted into
  // iddAgentLogins (deriveIddAgentLogins derives only operational-marker
  // authors), so the review-threads gate still treats that same actor's
  // unresolved feedback as actionable-blocking — a global promotion would fail
  // that merge gate open.
  assert.deepEqual(
    deriveIddAgentLogins({
      trustedMarkerLogins: ['kurone-kito'],
      operationalComments: [summaryDisp('kurone-kito')],
    }),
    [],
  );
  assert.ok(
    summarizeReviewThreadsForGate(
      [
        {
          id: 'T1',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: 'kurone-kito' },
                body: 'This logic is wrong; fix before merge.',
                createdAt: '2026-07-01T18:00:00Z',
              },
            ],
          },
        },
      ],
      { ...opts, iddAgentLogins: [] },
    ).actionableCount >= 1,
  );

  // Fail-closed: a NON-trusted author's machine disposition is not honored, and a
  // trusted actor's GENERAL `**Rejected**` review feedback is not a machine
  // disposition, so it stays a real comment in both gates.
  assert.equal(proceeds([summarySticky(1), summaryDisp('random-user')]), false);
  const general = [
    summarySticky(1),
    {
      id: 12,
      createdAt: '2026-07-01T12:00:00Z',
      body: '**Rejected** — I disagree with this',
      author: { login: 'kurone-kito' },
    },
  ];
  assert.equal(proceeds(general), false);
  assert.equal(unreplied(general), 2);
});

// #1191: classifyRegularBotComment → hasExplicitDispositionAfter must accept a
// disposition that names the advisory bot LOGIN (`coderabbitai[bot]`) — the
// canonical disposition-non-review-notices form — not only the `\bCodeRabbit\b`
// product word, which the login never matches (no boundary before the `ai`).
{
  const summarySticky = {
    id: 1,
    createdAt: '2026-07-01T00:00:00Z',
    body: `${CODERABBIT_SUMMARY_MARKER}\n\nSummary of changes.`,
    author: { login: 'coderabbitai[bot]' },
  };
  const laterDisposition = (body: string) => ({
    id: 2,
    createdAt: '2026-07-01T01:00:00Z',
    body,
    author: { login: 'kurone-kito' },
    lastEditedAt: null,
  });
  const classify = (dispositionBody: string) =>
    classifyRegularBotComment(
      summarySticky,
      [summarySticky, laterDisposition(dispositionBody)],
      [],
      { isDispositionAuthor: (login: string) => login === 'kurone-kito' },
    );

  test('#1191: a login-named disposition resolves a CodeRabbit summary sticky', () => {
    const result = classify(
      '**Accepted** — coderabbitai[bot] summary walkthrough confirmed; no action required.',
    );
    assert.equal(result?.classifier, 'RESOLVED');
  });

  test('#1191: the product-word disposition form still resolves the sticky', () => {
    const result = classify(
      "**Accepted** — CodeRabbit's summary reviewed; no action required.",
    );
    assert.equal(result?.classifier, 'RESOLVED');
  });

  test('#1191: a disposition naming neither login nor product word does not resolve (fail-closed)', () => {
    const result = classify('**Accepted** — reviewed; no action required.');
    assert.equal(result, null);
  });

  test('#1191: an IDD-scoped disposition author still excludes a reviewer-authored marker', () => {
    const result = classifyRegularBotComment(
      summarySticky,
      [
        summarySticky,
        {
          id: 3,
          createdAt: '2026-07-01T01:00:00Z',
          body: '**Accepted** — coderabbitai[bot] summary walkthrough looks fine.',
          author: { login: 'some-reviewer' },
        },
      ],
      [],
      { isDispositionAuthor: (login: string) => login === 'kurone-kito' },
    );
    assert.equal(result, null);
  });
}

// #3466: classifyRegularBotComment's CodeRabbit-only branch previously
// returned null unconditionally for every non-CodeRabbit author, so a
// dispositioned Codex usage-limit notice never became a cleanup candidate --
// observed live on PR #3456 (notice comment 5835065252, dispositioned by
// comment 5835210438) and again on the prior loop's merged PR #3444.
// Fixtures below are modeled on that PR #3456 pair. The new branch is
// opt-in via `includeCodexUsageLimitNotice` -- only `audit-pr-cleanup.mts`'s
// F4 caller passes it; `summarizeDispositionEvidenceForGate` and
// `summarizeRegularCommentsForGate` (the F2/F3 merge-gate consumers of this
// same classifier) do not, since each already carries its own multi-bot-safe
// carry-forward for this exact notice.
{
  const codexNotice = {
    id: 5835065252,
    createdAt: '2026-09-25T15:35:04Z',
    body:
      'You have reached your Codex usage limits for code reviews. You can ' +
      'see your limits in the [Codex usage dashboard]' +
      '(https://chatgpt.com/codex/cloud/settings/usage).',
    author: { login: 'chatgpt-codex-connector[bot]' },
  };
  const dispositionReply = {
    id: 5835210438,
    createdAt: '2026-09-25T15:45:16Z',
    body:
      '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
      '53e76e8c95520aa5cecdef7294fca825a3397cbc (Codex usage limits for ' +
      'code reviews reached); this is not a completed review ' +
      '(source: #issuecomment-5835065252)',
    author: { login: 'kurone-kito' },
  };
  const isDispositionAuthor = (login: string) => login === 'kurone-kito';

  test('#3466: a dispositioned Codex usage-limit notice becomes a cleanup candidate', () => {
    const result = classifyRegularBotComment(
      codexNotice,
      [codexNotice, dispositionReply],
      [],
      { isDispositionAuthor, includeCodexUsageLimitNotice: true },
    );
    assert.equal(result?.classifier, 'RESOLVED');
  });

  test('#3466: the same notice with no later trusted disposition stays skipped', () => {
    const result = classifyRegularBotComment(codexNotice, [codexNotice], [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });
    assert.equal(result, null);
  });

  test('#3466: a non-notice Codex comment stays unclassified', () => {
    const codexSummary = {
      id: 42,
      createdAt: '2026-09-25T15:00:00Z',
      body: 'Reviewed the diff; looks good overall, one nit inline.',
      author: { login: 'chatgpt-codex-connector[bot]' },
    };
    const result = classifyRegularBotComment(
      codexSummary,
      [codexSummary, dispositionReply],
      [],
      { isDispositionAuthor, includeCodexUsageLimitNotice: true },
    );
    assert.equal(result, null);
  });

  test('#3466: a dispositioned Codex notice stays unclassified by default (opt-in required)', () => {
    const result = classifyRegularBotComment(
      codexNotice,
      [codexNotice, dispositionReply],
      [],
      { isDispositionAuthor },
    );
    assert.equal(result, null);
  });

  test('#3466: a disposition naming a DIFFERENT bot does not resolve the Codex notice', () => {
    const wrongBotDisposition = {
      id: 99,
      createdAt: '2026-09-25T15:45:16Z',
      body:
        '**Rejected** — coderabbitai[bot] did not review HEAD ' +
        '53e76e8c95520aa5cecdef7294fca825a3397cbc (rate limited); this is ' +
        'not a completed review',
      author: { login: 'kurone-kito' },
    };
    const result = classifyRegularBotComment(
      codexNotice,
      [codexNotice, wrongBotDisposition],
      [],
      { isDispositionAuthor, includeCodexUsageLimitNotice: true },
    );
    assert.equal(result, null);
  });

  test('#3466: a disposition from an untrusted (non-IDD) author does not resolve the notice', () => {
    const untrustedDisposition = {
      ...dispositionReply,
      author: { login: 'some-random-commenter' },
    };
    const result = classifyRegularBotComment(
      codexNotice,
      [codexNotice, untrustedDisposition],
      [],
      { isDispositionAuthor, includeCodexUsageLimitNotice: true },
    );
    assert.equal(result, null);
  });

  // #3466 review history (PR #3470): three progressively stricter
  // order-based pairing schemes (bare "any qualifying disposition after
  // me", a count cap, then greedy chronological matching) each drew a new
  // correctness finding from a fresh review round -- order-based
  // reassignment can always misattribute a disposition to a notice it
  // never named. The final design drops order-based pairing entirely:
  // a disposition with no source id matching either PRESENT notice
  // resolves NEITHER, even though it postdates both and even though only
  // one disposition is "available" -- there is no fallback left to
  // reassign it to the older (or any) notice.
  test('#3466: a disposition matching neither present notice by source id resolves neither', () => {
    const firstNotice = {
      ...codexNotice,
      id: 1001,
      createdAt: '2026-09-25T15:00:00Z',
    };
    const secondNotice = {
      ...codexNotice,
      id: 1002,
      createdAt: '2026-09-25T15:10:00Z',
    };
    // Inherits dispositionReply's `(source: #issuecomment-5835065252)`
    // suffix, which names neither 1001 nor 1002.
    const unrelatedDisposition = {
      ...dispositionReply,
      id: 1003,
      createdAt: '2026-09-25T15:20:00Z',
    };
    const comments = [firstNotice, secondNotice, unrelatedDisposition];

    const resolvedFirst = classifyRegularBotComment(firstNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });
    const resolvedSecond = classifyRegularBotComment(
      secondNotice,
      comments,
      [],
      {
        isDispositionAuthor,
        includeCodexUsageLimitNotice: true,
      },
    );

    assert.equal(resolvedFirst, null);
    assert.equal(resolvedSecond, null);
  });

  // Complement: each notice with its OWN correctly source-bound disposition
  // resolves independently -- binding is per-comment-id, not order or count.
  test('#3466: two Codex notices each resolve via their own correctly-bound disposition', () => {
    const firstNotice = {
      ...codexNotice,
      id: 2001,
      createdAt: '2026-09-25T15:00:00Z',
    };
    const secondNotice = {
      ...codexNotice,
      id: 2002,
      createdAt: '2026-09-25T15:10:00Z',
    };
    const firstDisposition = {
      id: 2003,
      createdAt: '2026-09-25T15:05:00Z',
      body:
        '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
        'abc1234 (usage limits); this is not a completed review ' +
        '(source: #issuecomment-2001)',
      author: { login: 'kurone-kito' },
    };
    const secondDisposition = {
      id: 2004,
      createdAt: '2026-09-25T15:20:00Z',
      body:
        '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
        'abc1234 (usage limits); this is not a completed review ' +
        '(source: #issuecomment-2002)',
      author: { login: 'kurone-kito' },
    };
    const comments = [
      firstNotice,
      firstDisposition,
      secondNotice,
      secondDisposition,
    ];

    const resolvedFirst = classifyRegularBotComment(firstNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });
    const resolvedSecond = classifyRegularBotComment(
      secondNotice,
      comments,
      [],
      {
        isDispositionAuthor,
        includeCodexUsageLimitNotice: true,
      },
    );

    assert.equal(resolvedFirst?.classifier, 'RESOLVED');
    assert.equal(resolvedSecond?.classifier, 'RESOLVED');
  });

  // A disposition with no source id matching the present notice, whether
  // or not it happens to postdate it, never resolves it -- exact binding
  // only, no order-based fallback exists to reassign a stray disposition.
  test('#3466: a disposition matching no present notice by source id cannot cover it', () => {
    const strayDisposition = {
      ...dispositionReply,
      id: 3001,
      createdAt: '2026-09-25T14:00:00Z',
    };
    const onlyNotice = {
      ...codexNotice,
      id: 3002,
      createdAt: '2026-09-25T15:00:00Z',
    };
    const comments = [strayDisposition, onlyNotice];

    const result = classifyRegularBotComment(onlyNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });

    assert.equal(result, null);
  });

  // #3466 (Copilot review, PR #3470): the canonical machine-generated
  // disposition body already names its own source notice's REST comment id
  // in a trailing `(source: #issuecomment-{id})` suffix. An exact,
  // unambiguous binding on that id must win over order-based guessing --
  // the older notice must not resolve merely because it comes first when a
  // single disposition explicitly names the NEWER one.
  test('#3466: a disposition bound by source-comment-id resolves the notice it names, not an older one by mere order', () => {
    const olderNotice = {
      ...codexNotice,
      id: 101,
      createdAt: '2026-09-25T15:00:00Z',
    };
    const newerNotice = {
      ...codexNotice,
      id: 102,
      createdAt: '2026-09-25T15:10:00Z',
    };
    const dispositionForNewer = {
      id: 103,
      createdAt: '2026-09-25T15:20:00Z',
      body:
        '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
        'abc1234 (usage limits); this is not a completed review ' +
        '(source: #issuecomment-102)',
      author: { login: 'kurone-kito' },
    };
    const comments = [olderNotice, newerNotice, dispositionForNewer];

    const resolvedOlder = classifyRegularBotComment(olderNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });
    const resolvedNewer = classifyRegularBotComment(newerNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });

    assert.equal(resolvedOlder, null);
    assert.equal(resolvedNewer?.classifier, 'RESOLVED');
  });

  // #3466 (second Copilot review, PR #3470): a disposition whose source id
  // names a PRESENT notice, but whose own timestamp predates that notice
  // (an internally inconsistent, invalid binding), must be discarded
  // outright -- not left in the fallback pool, where order-based pass 2
  // could otherwise reassign it to a completely different, older notice
  // its own declared content never named.
  test('#3466: a chronologically invalid but resolvable source binding is discarded, not reassigned to an older notice', () => {
    const olderNotice = {
      ...codexNotice,
      id: 301,
      createdAt: '2026-09-25T15:00:00Z',
    };
    const newerNotice = {
      ...codexNotice,
      id: 302,
      createdAt: '2026-09-25T15:10:00Z',
    };
    // Names the NEWER notice (302) but is timestamped before it exists --
    // an invalid disposition, since nothing can disposition a comment that
    // has not been posted yet.
    const invalidDisposition = {
      id: 303,
      createdAt: '2026-09-25T15:05:00Z',
      body:
        '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
        'abc1234 (usage limits); this is not a completed review ' +
        '(source: #issuecomment-302)',
      author: { login: 'kurone-kito' },
    };
    const comments = [olderNotice, newerNotice, invalidDisposition];

    const resolvedOlder = classifyRegularBotComment(olderNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });
    const resolvedNewer = classifyRegularBotComment(newerNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });

    assert.equal(resolvedOlder, null);
    assert.equal(resolvedNewer, null);
  });

  // #3466 (fifth Copilot review, PR #3470): a disposition bound to a PRESENT
  // comment that is a normal Codex comment, not a usage-limit notice, must
  // never resolve an unrelated, actually-undispositioned notice. This was a
  // real gap under the order-based fallback (an unrecognized source id fell
  // through to reassignment); dropping that fallback entirely
  // (`resolvedCodexUsageLimitNotices` no longer has a pass 2) already closes
  // it structurally -- this test pins that as a regression guard.
  test('#3466: a disposition bound to a present non-notice comment does not resolve an unrelated notice', () => {
    const olderNotice = {
      ...codexNotice,
      id: 401,
      createdAt: '2026-09-25T15:00:00Z',
    };
    const normalCodexComment = {
      id: 402,
      createdAt: '2026-09-25T15:10:00Z',
      body: 'Reviewed the diff; looks fine overall.',
      author: { login: 'chatgpt-codex-connector[bot]' },
    };
    const dispositionForNormalComment = {
      id: 403,
      createdAt: '2026-09-25T15:20:00Z',
      body:
        '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
        'abc1234 (usage limits); this is not a completed review ' +
        '(source: #issuecomment-402)',
      author: { login: 'kurone-kito' },
    };
    const comments = [
      olderNotice,
      normalCodexComment,
      dispositionForNormalComment,
    ];

    const resolvedOlder = classifyRegularBotComment(olderNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });

    assert.equal(resolvedOlder, null);
  });

  // `restCommentId`'s GraphQL-shaped path: `audit-pr-cleanup.mts`'s real
  // callers fetch comments over GraphQL, whose `id` is a node id
  // (`IC_kwDO...`), never a REST-numeric id or numeric string -- every
  // other fixture above uses a plain-number `id` and so never exercises
  // this branch. The REST id is instead recovered from the comment's own
  // `url`, which always ends in `#issuecomment-{REST id}` regardless.
  test('#3466: resolves a notice via restCommentId extracted from a GraphQL-shaped url, not a numeric id', () => {
    const graphqlNotice = {
      id: 'IC_kwDOexample5001',
      url: 'https://github.com/kurone-kito/idd-skill/pull/3470#issuecomment-5001',
      createdAt: '2026-09-25T15:00:00Z',
      body: 'You have reached your Codex usage limits for code reviews.',
      author: { login: 'chatgpt-codex-connector[bot]' },
    };
    const graphqlDisposition = {
      id: 'IC_kwDOexample5002',
      createdAt: '2026-09-25T15:10:00Z',
      body:
        '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD ' +
        'abc1234 (usage limits); this is not a completed review ' +
        '(source: #issuecomment-5001)',
      author: { login: 'kurone-kito' },
    };
    const comments = [graphqlNotice, graphqlDisposition];

    const result = classifyRegularBotComment(graphqlNotice, comments, [], {
      isDispositionAuthor,
      includeCodexUsageLimitNotice: true,
    });

    assert.equal(result?.classifier, 'RESOLVED');
  });
}

// #1313: classifyRegularBotComment -> hasCompletedBotThreadDispositions ->
// hasFreshDisposition still requires a fresh disposition for a CodeRabbit
// thread finding that was edited in place after its disposition (updatedAt
// bumped past createdAt) -- the mechanical gate stays fail-closed (see the
// #1313 background comment above): it cannot tell a cosmetic edit from a
// substantive one, so it must not silently resolve the summary sticky. The
// advisory-only in-place-edit diagnostic (summarizeDispositionEvidenceForGate)
// is the intended place for an agent to recognize and verify this pattern,
// not this mechanical completion check.
test('#1313: a CodeRabbit summary sticky stays unresolved when its own thread finding was edited in place after disposition', () => {
  const summarySticky = {
    id: 1,
    createdAt: '2026-07-01T00:00:00Z',
    body: `${CODERABBIT_SUMMARY_MARKER}\n\nSummary of changes.`,
    author: { login: 'coderabbitai[bot]' },
  };

  const result = classifyRegularBotComment(
    summarySticky,
    [summarySticky],
    [
      {
        id: 'thread-1',
        isResolved: true,
        comments: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              author: { login: 'coderabbitai[bot]' },
              createdAt: '2026-07-01T00:00:00Z',
              updatedAt: '2026-07-01T02:00:00Z',
              body: '**Potential issue**: this needs a null check.',
            },
            {
              author: { login: 'kurone-kito' },
              createdAt: '2026-07-01T00:30:00Z',
              body: '**Rejected** — verified: not applicable here',
            },
          ],
        },
      },
    ],
    { isDispositionAuthor: (login: string) => login === 'kurone-kito' },
  );

  assert.equal(result, null);
});

// #3260: CodeRabbit edits its summary comment IN PLACE when it starts (or
// pauses) a review, so an in-progress or paused revision is byte-for-byte
// indistinguishable from a genuine walkthrough at the outer
// `summarize by coderabbit.ai` wrapper level. Fixtures below are trimmed
// (exact marker HTML comments + minimal surrounding structure) from the
// live comments the issue cites, verified against their GraphQL
// `userContentEdits` revision history on 2026-09-24:
// - PR #3196 comment `5789875341`: HEAD `a5a56e57` committed at
//   2026-09-23T07:12:24Z (confirmed via `gh api
//   repos/kurone-kito/idd-skill/commits/a5a56e57...`). The 07:13:25Z
//   revision is the in-progress state (no "No actionable comments"
//   text); the 07:20:35Z revision is the completed review (with that
//   sentence); the 06:10:19Z revision is a genuine completed walkthrough
//   without that sentence.
// - PR #3154 comment `5743189569`: one of 23 (of 48 total) paused
//   revisions, still trailing the "No actionable comments were
//   generated" sentence retained from the prior completed review.
{
  const PR3196_IN_PROGRESS_BODY =
    `${CODERABBIT_SUMMARY_MARKER}\n` +
    `${CODERABBIT_REVIEW_IN_PROGRESS_MARKER}\n\n` +
    '> [!NOTE]\n' +
    '> Currently processing new changes in this PR. This may take a few minutes, please wait...\n\n' +
    '<!-- end of auto-generated comment: review in progress by coderabbit.ai -->';
  const PR3196_COMPLETED_NO_ACTIONABLE_BODY =
    `${CODERABBIT_SUMMARY_MARKER}\n` +
    '<!-- recent_review_start -->\n\n' +
    'No actionable comments were generated in the recent review. 🎉';
  const PR3154_PAUSED_BODY =
    `${CODERABBIT_SUMMARY_MARKER}\n` +
    `${CODERABBIT_REVIEW_PAUSED_MARKER}\n\n` +
    '> [!NOTE]\n> ## Reviews paused\n> \n' +
    '> It looks like this branch is under active development. To avoid ' +
    'overwhelming you with review comments due to an influx of new ' +
    'commits, CodeRabbit has automatically paused this review.\n\n' +
    '<!-- end of auto-generated comment: review paused by coderabbit.ai -->\n' +
    '<!-- recent_review_start -->\n\n' +
    'No actionable comments were generated in the recent review. 🎉';
  const PR3160_IN_PROGRESS_STALE_SENTENCE_BODY =
    `${CODERABBIT_SUMMARY_MARKER}\n` +
    `${CODERABBIT_REVIEW_IN_PROGRESS_MARKER}\n\n` +
    '> [!NOTE]\n' +
    '> Currently processing new changes in this PR. This may take a few minutes, please wait...\n\n' +
    '<!-- end of auto-generated comment: review in progress by coderabbit.ai -->\n\n' +
    '<!-- recent_review_start -->\n\n' +
    'No actionable comments were generated in the recent review. 🎉';

  test('#3260: computeSecondaryAdvisoryReviewSettlement reports pending (neither settled nor declined) for the PR #3196 in-progress revision', () => {
    const result = computeSecondaryAdvisoryReviewSettlement(
      [
        {
          author: { login: 'coderabbitai[bot]' },
          createdAt: '2026-09-23T05:59:10Z',
          updatedAt: '2026-09-23T07:13:25Z',
          body: PR3196_IN_PROGRESS_BODY,
        },
      ],
      {
        secondaryBotLogin: 'coderabbitai[bot]',
        headCommittedAt: '2026-09-23T07:12:24Z',
      },
    );
    assert.deepEqual(result, {
      settled: false,
      settledAt: null,
      declined: false,
    });
  });

  // Copilot review (PR #3412): the in-progress marker predicate is
  // CodeRabbit-specific, so it must not fire for a DIFFERENTLY configured
  // secondary bot whose own comment happens to contain the same literal
  // marker text -- `computeSecondaryAdvisoryReviewSettlement` filters
  // `comments` by whichever login `secondaryBotLogin` names, not
  // necessarily CodeRabbit, before these body-shape checks ever run.
  // #3261 update: this scenario is now subsumed by a much broader rule --
  // an identity with no completion recognizer at all (like
  // "some-other-bot[bot]") can never settle regardless of body content, so
  // the coincidental marker text is moot; the result is pending either way,
  // no longer settled as it was before #3261.
  test('#3261: a non-CodeRabbit, non-Codex secondary bot never settles, even on a body that coincidentally contains the CodeRabbit in-progress marker text', () => {
    const result = computeSecondaryAdvisoryReviewSettlement(
      [
        {
          author: { login: 'some-other-bot[bot]' },
          createdAt: '2026-09-23T05:59:10Z',
          updatedAt: '2026-09-23T07:13:25Z',
          body: PR3196_IN_PROGRESS_BODY,
        },
      ],
      {
        secondaryBotLogin: 'some-other-bot[bot]',
        headCommittedAt: '2026-09-23T07:12:24Z',
      },
    );
    assert.equal(result.settled, false);
    assert.equal(result.settledAt, null);
    assert.equal(result.declined, false);
  });

  test('#3260: computeSecondaryAdvisoryReviewSettlement settles once the same comment is edited into the completed revision', () => {
    const result = computeSecondaryAdvisoryReviewSettlement(
      [
        {
          author: { login: 'coderabbitai[bot]' },
          createdAt: '2026-09-23T05:59:10Z',
          updatedAt: '2026-09-23T07:20:35Z',
          body: PR3196_COMPLETED_NO_ACTIONABLE_BODY,
        },
      ],
      {
        secondaryBotLogin: 'coderabbitai[bot]',
        headCommittedAt: '2026-09-23T07:12:24Z',
      },
    );
    assert.equal(result.settled, true);
    assert.equal(result.settledAt, '2026-09-23T07:20:35Z');
    assert.equal(result.declined, false);
  });

  test('#3260: a paused CodeRabbit revision is a non-review notice, not a summary, and settles as declined', () => {
    assert.equal(isAdvisoryNonReviewNotice(PR3154_PAUSED_BODY), true);
    assert.equal(isReviewSummaryComment(PR3154_PAUSED_BODY), false);
    const result = computeSecondaryAdvisoryReviewSettlement(
      [
        {
          author: { login: 'coderabbitai[bot]' },
          createdAt: '2026-09-19T15:44:25Z',
          updatedAt: '2026-09-20T11:16:35Z',
          body: PR3154_PAUSED_BODY,
        },
      ],
      {
        secondaryBotLogin: 'coderabbitai[bot]',
        headCommittedAt: '2026-09-19T00:00:00Z',
      },
    );
    assert.equal(result.declined, true);
    assert.equal(result.settled, false);
  });

  // #1191-style positive control: `threads: []` and the real
  // `coderabbitai[bot]` author, asserting `=== null` explicitly (not merely
  // "not RESOLVED") so the fixture is proven to actually reach the new
  // early return rather than passing for an unrelated reason
  // (`classifyRegularBotComment` also returns `null` for a non-CodeRabbit
  // author, an unresolved known-bot thread, or a body that never starts
  // with `CODERABBIT_SUMMARY_MARKER`).
  test('#3260: classifyRegularBotComment never resolves the PR #3160 in-progress revision, even with a stale "No actionable comments" sentence', () => {
    const comment = {
      id: 1,
      createdAt: '2026-09-20T11:13:47Z',
      body: PR3160_IN_PROGRESS_STALE_SENTENCE_BODY,
      author: { login: 'coderabbitai[bot]' },
    };
    const result = classifyRegularBotComment(comment, [comment], []);
    assert.equal(result, null);
    // Positive control: the same trailing "No actionable comments"
    // sentence, minus the in-progress marker block, resolves via the
    // pre-existing branch -- proving the marker (not some other property
    // of the fixture) is what gates the null above.
    const withoutMarker = {
      ...comment,
      body: PR3196_COMPLETED_NO_ACTIONABLE_BODY,
    };
    assert.equal(
      classifyRegularBotComment(withoutMarker, [withoutMarker], [])?.classifier,
      'RESOLVED',
    );
  });

  test('#3260: classifyRegularBotComment never resolves the PR #3154 paused revision', () => {
    const comment = {
      id: 2,
      createdAt: '2026-09-20T11:16:35Z',
      body: PR3154_PAUSED_BODY,
      author: { login: 'coderabbitai[bot]' },
    };
    const result = classifyRegularBotComment(comment, [comment], []);
    assert.equal(result, null);
    // Positive control: the same body minus the paused marker block still
    // resolves via the "No actionable comments" sentence it retains.
    const withoutMarker = {
      ...comment,
      body: `${CODERABBIT_SUMMARY_MARKER}\n<!-- recent_review_start -->\n\nNo actionable comments were generated in the recent review. 🎉`,
    };
    assert.equal(
      classifyRegularBotComment(withoutMarker, [withoutMarker], [])?.classifier,
      'RESOLVED',
    );
  });
}

// #2335: buildPreMergeReadinessSummary/computePreMergeReadinessBlockers --
// advisoryWait.secondaryQuietWindow.
function secondaryQuietWindowOf(summary: unknown): {
  minutes: number;
  configuredMinutes: number;
  anchorAt: string;
  elapsedMinutes: number | null;
  elapsed: boolean;
  remainingMinutes: number | null;
  declined: boolean;
} {
  return (summary as { secondaryQuietWindow: Record<string, unknown> })
    .secondaryQuietWindow as {
    minutes: number;
    configuredMinutes: number;
    anchorAt: string;
    elapsedMinutes: number | null;
    elapsed: boolean;
    remainingMinutes: number | null;
    declined: boolean;
  };
}

test('#2335: secondaryQuietWindowMinutes omitted/0 never adds a secondary-quiet-window blocker (default off, unchanged behavior)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const ready = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });
  assert.equal(secondaryQuietWindowOf(ready).elapsed, true);
  assert.deepEqual(ready.blockers, computePreMergeReadinessBlockers(ready));
  assert.ok(
    !(ready.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );

  const explicitZero = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 0,
  });
  assert.deepEqual(explicitZero, ready);
});

test('#2335: a positive secondaryQuietWindowMinutes blocks when the window has not yet elapsed since the last substantive activity', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // The clean fixture's own effective activity ceiling is 2026-05-11T23:56:00Z
  // and options.now is 2026-05-12T00:00:00Z -- 4 minutes elapsed.
  const blocked = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 10,
  });
  const status = secondaryQuietWindowOf(blocked);
  assert.equal(status.minutes, 10);
  assert.equal(status.elapsedMinutes, 4);
  assert.equal(status.remainingMinutes, 6);
  assert.equal(status.elapsed, false);
  assert.equal(blocked.ready, false);
  const gates = (blocked.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.deepEqual(gates, ['secondary-quiet-window']);
  assert.deepEqual(blocked.blockers, computePreMergeReadinessBlockers(blocked));
});

test('#2335: the same window elapsing with nothing new clears the blocker', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const cleared = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 2,
  });
  const status = secondaryQuietWindowOf(cleared);
  assert.equal(status.elapsedMinutes, 4);
  assert.equal(status.elapsed, true);
  assert.equal(status.remainingMinutes, 0);
  assert.ok(
    !(cleared.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
  assert.deepEqual(cleared.blockers, computePreMergeReadinessBlockers(cleared));
});

// #4167: the dogfood value `advisoryWait.secondaryQuietWindow: "PT5M"` in
// .github/idd/config.json. It must resolve to five minutes, gate the readiness
// verdict until five minutes after the last substantive activity, use the
// min(5, configured) settled buffer on the settled path, and still clear at
// once on a decline. The value is read from the committed config, not a
// literal, so drifting that file back to another duration fails these tests.
function committedQuietWindowMinutes(): number {
  return resolveAdvisorySecondaryQuietWindowMinutes(
    readJson('.github/idd/config.json'),
  );
}

test('#4167: a PT5M secondaryQuietWindow resolves to five minutes and gates the readiness verdict until five minutes have passed', () => {
  const minutes = committedQuietWindowMinutes();
  assert.equal(minutes, 5);

  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const options = {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: minutes,
  };
  // The clean fixture's activity anchor is 23:56:00Z, so 00:00:00Z is four
  // minutes in and 00:01:00Z is exactly five.
  const blocked = buildPreMergeReadinessSummary(fixture.input, options);
  assert.equal(secondaryQuietWindowOf(blocked).elapsedMinutes, 4);
  assert.equal(secondaryQuietWindowOf(blocked).elapsed, false);
  assert.ok(
    (blocked.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );

  const cleared = buildPreMergeReadinessSummary(fixture.input, {
    ...options,
    now: '2026-05-12T00:01:00Z',
  });
  assert.equal(secondaryQuietWindowOf(cleared).minutes, 5);
  assert.equal(secondaryQuietWindowOf(cleared).elapsedMinutes, 5);
  assert.equal(secondaryQuietWindowOf(cleared).elapsed, true);
  assert.ok(
    !(cleared.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
});

test('#4167: the PT5M window clears the settled path on min(5, configured) and a decline at once', () => {
  const minutes = committedQuietWindowMinutes();
  const anchorAt = '2026-05-11T23:56:00Z';

  // Settled path: anchored on the settlement time, not the older activity
  // anchor, and capped at the five-minute buffer.
  const settledBeforeBuffer = buildSecondaryQuietWindowStatus({
    minutes,
    effectiveMaxActivityUpdatedAt: '2026-05-11T20:00:00Z',
    secondaryBotSettledAt: anchorAt,
    now: '2026-05-12T00:00:59Z',
  });
  assert.equal(settledBeforeBuffer.anchorAt, anchorAt);
  assert.equal(settledBeforeBuffer.minutes, 5);
  assert.equal(settledBeforeBuffer.configuredMinutes, 5);
  assert.equal(settledBeforeBuffer.elapsed, false);

  const settledAtBuffer = buildSecondaryQuietWindowStatus({
    minutes,
    effectiveMaxActivityUpdatedAt: '2026-05-11T20:00:00Z',
    secondaryBotSettledAt: anchorAt,
    now: '2026-05-12T00:01:00Z',
  });
  assert.equal(settledAtBuffer.elapsedMinutes, 5);
  assert.equal(settledAtBuffer.elapsed, true);

  // Declined: the wait is skipped at once, with no delay.
  const declined = buildSecondaryQuietWindowStatus({
    minutes,
    effectiveMaxActivityUpdatedAt: anchorAt,
    secondaryBotDeclined: true,
    now: anchorAt,
  });
  assert.equal(declined.declined, true);
  assert.equal(declined.elapsed, true);
  assert.equal(declined.anchorAt, 'declined');
});

test('#2335: a genuinely unresolved thread keeps the anchor fresh, so the window never elapses while real work is pending', () => {
  const fixture = readJson(
    'fixtures/pre-merge-readiness/unresolved-thread.json',
  );
  const blocked = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 1440,
  });
  const status = secondaryQuietWindowOf(blocked);
  // The unresolved thread's own raw activity is the effective ceiling, same
  // value already asserted in the fixture's own expected.reviewCurrency.
  assert.equal(
    status.anchorAt,
    (
      fixture.expected.reviewCurrency.live.effective as {
        maxActivityUpdatedAt: string;
      }
    ).maxActivityUpdatedAt,
  );
  assert.equal(status.elapsed, false);
  const gates = (blocked.blockers as { gate: string }[]).map(
    (blocker) => blocker.gate,
  );
  assert.ok(gates.includes('secondary-quiet-window'));
});

test('#2335: a disposition reply, a watermark, and an ack-only bot comment never reopen the window (reuses the ack-only-current fixture)', () => {
  const fixture = readJson(
    'fixtures/pre-merge-readiness/ack-only-current.json',
  );
  const withWindow = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 2,
  });
  // ack-only-current's post-disposition bot ack is ack-only, so it stays out
  // of the ceiling (protocol-helpers.mts's ackOnlyPostDisposition
  // classification). #4123 also leaves the trusted disposition at 23:55:30
  // out of the quiet-window anchor, so the anchor is the unresolved thread's
  // reply at 23:56:00; that is already 4min before options.now, so the
  // window has elapsed, exactly as the review-currency gate proceeds here.
  assert.equal(
    secondaryQuietWindowOf(withWindow).anchorAt,
    '2026-05-11T23:56:00Z',
  );
  assert.equal(secondaryQuietWindowOf(withWindow).elapsed, true);
  assert.ok(
    !(withWindow.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
});

test('#2335: an issue-comment disposition with nothing after it but an ack does not anchor the window; the latest other activity does (#4123)', () => {
  const fixture = readJson(
    'fixtures/pre-merge-readiness/disposition-reply-latest.json',
  );
  const status = secondaryQuietWindowOf(
    buildPreMergeReadinessSummary(fixture.input, {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 2,
    }),
  );
  // The trusted issue-comment disposition (23:55:00) still counts for
  // latestDispositionAt, so the courtesy bot ack (updated 23:57:00) is
  // ack-only and stays out of the ceiling. #4123 also leaves the
  // disposition's own timestamp out of the quiet-window anchor, so the anchor
  // is the latest remaining activity: Copilot's approval at 23:54:00. The
  // owner approval is at 23:53:00 in this fixture (it used to share 23:55:00
  // with the disposition, which hid the rule). now (23:59:00) is 5min past
  // that anchor, so a 2min window has already elapsed.
  assert.equal(status.anchorAt, '2026-05-11T23:54:00Z');
  assert.equal(status.elapsedMinutes, 5);
  assert.equal(status.elapsed, true);
  assert.equal(status.remainingMinutes, 0);
});

// #4123: the quiet-window anchor leaves out only the own timestamp of an
// unedited top-level disposition by a trusted author. Each case below reuses
// the disposition-reply-latest input and overrides its comments, reviews and
// threads. The agent login sits in iddAgentLogins, which is what opens the ack
// window for the advisory-bot comments below.
const QUIET_T0 = '2026-05-11T23:40:00Z';
const QUIET_T3 = '2026-05-11T23:43:00Z';
const QUIET_T4 = '2026-05-11T23:44:00Z';
const QUIET_T5 = '2026-05-11T23:45:00Z';
const QUIET_T6 = '2026-05-11T23:46:00Z';

type LiveReviewCurrency = {
  effective: { maxActivityUpdatedAt: string };
  ackOnly: { items: { kind: string; id: string }[] };
};

function liveReviewCurrencyOf(summary: unknown): LiveReviewCurrency {
  return (summary as { reviewCurrency: { live: LiveReviewCurrency } })
    .reviewCurrency.live;
}

function quietAnchorSummary({
  comments = [],
  reviews = [],
  threads = [],
  trustedMarkerLogins,
}: {
  comments?: unknown[];
  reviews?: unknown[];
  threads?: unknown[];
  trustedMarkerLogins?: string[];
}) {
  const fixture = readJson(
    'fixtures/pre-merge-readiness/disposition-reply-latest.json',
  );
  return buildPreMergeReadinessSummary(
    { ...fixture.input, comments, reviews, threads },
    {
      ...fixture.options,
      ...(trustedMarkerLogins ? { trustedMarkerLogins } : {}),
      iddAgentLogins: ['idd-agent'],
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
    },
  );
}

function quietComment(
  id: string,
  login: string,
  at: string,
  body: string,
  lastEditedAt: string | null = null,
) {
  return {
    id,
    author: { login },
    createdAt: at,
    updatedAt: lastEditedAt ?? at,
    lastEditedAt,
    body,
    replies: [],
  };
}

function copilotReviewAt(at: string) {
  return {
    author: { login: 'copilot-pull-request-reviewer[bot]' },
    state: 'APPROVED',
    commitId: '',
    submittedAt: at,
    createdAt: at,
    updatedAt: at,
  };
}

test('#4123: an agent disposition issue comment does not move the quiet anchor off the review it answers, even with a later trusted watermark', () => {
  const fixture = readJson(
    'fixtures/pre-merge-readiness/disposition-reply-latest.json',
  );
  const watermark = fixture.input.comments.find(
    (comment: { id: string }) => comment.id === 'watermark-clean',
  );
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'agent-disposition',
        'idd-agent',
        QUIET_T4,
        '**Accepted** — advisory summary confirmed; no action required.',
      ),
      { ...watermark, createdAt: QUIET_T6, updatedAt: QUIET_T6 },
    ],
    reviews: [copilotReviewAt(QUIET_T0)],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T0);
  assert.equal(
    liveReviewCurrencyOf(summary).effective.maxActivityUpdatedAt,
    QUIET_T4,
  );
});

test('#4123: a courtesy advisory-bot ack after an agent disposition leaves the quiet anchor on the review', () => {
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'agent-disposition',
        'idd-agent',
        QUIET_T4,
        '**Accepted** — no action required.',
      ),
      quietComment(
        'bot-thanks',
        'coderabbitai[bot]',
        QUIET_T5,
        'Thanks for confirming!',
      ),
    ],
    reviews: [copilotReviewAt(QUIET_T0)],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T0);
  assert.ok(
    liveReviewCurrencyOf(summary).ackOnly.items.some(
      (item) => item.kind === 'comment' && item.id === 'bot-thanks',
    ),
  );
});

test('#4123: an unresolved review thread with a comment newer than the review moves the quiet anchor to that comment', () => {
  const summary = quietAnchorSummary({
    reviews: [copilotReviewAt(QUIET_T0)],
    threads: [
      {
        id: 'thread-open',
        isResolved: false,
        comments: {
          nodes: [
            quietComment(
              'thread-comment',
              'copilot-pull-request-reviewer[bot]',
              QUIET_T3,
              'Consider a guard here.',
            ),
          ],
        },
      },
    ],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T3);
});

test('#4123: a resolved thread whose agent reply is a disposition still anchors the quiet window on that reply', () => {
  const summary = quietAnchorSummary({
    threads: [
      {
        id: 'thread-resolved',
        isResolved: true,
        comments: {
          nodes: [
            quietComment(
              'thread-copilot',
              'copilot-pull-request-reviewer[bot]',
              QUIET_T0,
              'Consider a guard here.',
            ),
            quietComment(
              'thread-agent-reply',
              'idd-agent',
              QUIET_T4,
              '**Accepted** — guard added.',
            ),
          ],
        },
      },
    ],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T4);
});

test('#4123: a top-level disposition by an author outside the trusted set still anchors the quiet window', () => {
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'outsider-disposition',
        'outside-reviewer',
        QUIET_T4,
        '**Accepted** — no action required.',
      ),
    ],
    reviews: [copilotReviewAt(QUIET_T0)],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T4);
});

test('#4123: an advisory-bot disposition-shaped top-level comment still anchors the quiet window', () => {
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'bot-disposition',
        'coderabbitai[bot]',
        QUIET_T4,
        '**Accepted** — restating the finding.',
      ),
    ],
    reviews: [copilotReviewAt(QUIET_T0)],
    // The bot is trusted as a marker actor here, so only the advisory-bot
    // guard keeps its disposition-shaped comment out of the exclusion.
    trustedMarkerLogins: ['kurone-kito', 'coderabbitai[bot]'],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T4);
});

test('#4123: an edited trusted disposition keeps its edit time in the quiet anchor (only unedited dispositions are left out)', () => {
  const editedAt = '2026-05-11T23:47:00Z';
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'edited-disposition',
        'idd-agent',
        QUIET_T4,
        '**Accepted** — reworded after review.',
        editedAt,
      ),
    ],
    reviews: [copilotReviewAt(QUIET_T0)],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, editedAt);
});

test('#4123: a disposition by a trusted marker actor outside iddAgentLogins also leaves the quiet anchor on the review', () => {
  // kurone-kito is trusted only through the fixture's trustedMarkerLogins.
  // quietAnchorSummary replaces the fixture's iddAgentLogins with idd-agent,
  // so this author is not a disposition author (protocol-helpers.mts).
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'maintainer-disposition',
        'kurone-kito',
        QUIET_T4,
        '**Accepted** — no action required.',
      ),
    ],
    reviews: [copilotReviewAt(QUIET_T0)],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, QUIET_T0);
  assert.equal(
    liveReviewCurrencyOf(summary).effective.maxActivityUpdatedAt,
    QUIET_T4,
  );
});

test('#4123: a trusted disposition that is the only activity leaves the quiet anchor absent, so the gate reports the window elapsed', () => {
  const summary = quietAnchorSummary({
    comments: [
      quietComment(
        'lone-disposition',
        'idd-agent',
        QUIET_T4,
        '**Accepted** — no action required.',
      ),
    ],
  });
  assert.equal(secondaryQuietWindowOf(summary).anchorAt, 'none');
  assert.equal(secondaryQuietWindowOf(summary).elapsed, true);
});

test('#2335: computePreMergeReadinessBlockers never blocks on an entirely absent secondaryQuietWindow evidence field (backward compatible with a hand-built or unmigrated report)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const ready = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });
  const { secondaryQuietWindow: _omitted, ...withoutField } = ready as Record<
    string,
    unknown
  >;
  assert.deepEqual(
    computePreMergeReadinessBlockers(withoutField),
    computePreMergeReadinessBlockers(ready),
  );
});

test('#2335: a new unresolved finding arriving inside an already-elapsed window reopens it (acceptance criterion: a new finding returns the loop to E1)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  // Baseline: with the fixture's own anchor (23:56) and now (00:00), a 2min
  // window has already elapsed (4min >= 2min) -- same as the "elapsing with
  // nothing new" test above.
  const alreadyElapsed = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 2,
  });
  assert.equal(secondaryQuietWindowOf(alreadyElapsed).elapsed, true);

  // A late secondary-bot finding lands as a new unresolved thread, one
  // minute before `now` -- the exact scenario #2335 measured on PR #2330.
  // It pushes the effective activity ceiling forward, so the same 2min
  // window has NOT elapsed against this new anchor: the window reopens.
  const reopened = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      threads: [
        ...fixture.input.threads,
        {
          id: 'thread-late-secondary-finding',
          isResolved: false,
          updatedAt: '',
          reviewerReopenedAt: '',
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                author: { login: 'coderabbitai[bot]' },
                body: 'This still needs a null check.',
                createdAt: '2026-05-11T23:59:00Z',
                updatedAt: '2026-05-11T23:59:00Z',
                pullRequestReview: { id: 'review-late' },
              },
            ],
          },
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 2,
    },
  );
  const status = secondaryQuietWindowOf(reopened);
  assert.equal(status.anchorAt, '2026-05-11T23:59:00Z');
  assert.equal(status.elapsedMinutes, 1);
  assert.equal(status.elapsed, false);
  assert.ok(
    (reopened.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
});

// #3186: secondaryQuietWindow with two configured secondary logins.

const TWO_SECONDARY_LOGINS = [
  'coderabbitai[bot]',
  'chatgpt-codex-connector[bot]',
];
const TWO_SECONDARY_HEAD_COMMITTED_AT = '2026-05-11T23:50:00Z';

function declinedNoticeComment(login: string, createdAt: string) {
  return {
    author: { login },
    body: '## Review limit reached\n\nRate limited for this HEAD.',
    createdAt,
    updatedAt: createdAt,
  };
}

// #3261: a genuinely settled review must now be a RECOGNIZED COMPLETED
// shape for its identity, not plain prose -- a CodeRabbit summary with none
// of the in-progress/paused/skip-review markers, or a Codex status table
// whose row for the current HEAD reads Completed. Every call site below
// uses `fixtures/pre-merge-readiness/clean.json`'s own `prHeadSha`
// (`1111111111111111111111111111111111111111`) unchanged, so the Codex
// table's commit cell is a prefix of that same SHA.
const GENUINE_REVIEW_HEAD_SHA_PREFIX = '1111111';

function genuineReviewComment(login: string, createdAt: string) {
  const isCodex = login.toLowerCase().includes('codex');
  const body = isCodex
    ? '<!-- codex-pull-request-review-summary -->\n\n' +
      '## Codex Review Summary\n\n' +
      '| Review | Status | Commit | Review trigger |\n' +
      '| --- | --- | --- | --- |\n' +
      `| 📝 **Code Review** | ✅ **Completed** | \`${GENUINE_REVIEW_HEAD_SHA_PREFIX}\` | PR opened |\n`
    : '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n' +
      '## Walkthrough\nLooks fine to me.';
  return {
    author: { login },
    body,
    createdAt,
    updatedAt: createdAt,
  };
}

test('#3186: two secondary logins with neither having posted yet keeps the full window, same as the single-login pending case', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    secondaryQuietWindowMinutes: 10,
    secondaryBotLogins: TWO_SECONDARY_LOGINS,
    advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
  });
  const status = secondaryQuietWindowOf(summary);
  // Same anchor/elapsed/remaining as the single-login pending test above
  // (the fixture's own effective activity ceiling, 4min before now) --
  // neither login has posted anything yet, so both are pending.
  assert.equal(status.anchorAt, '2026-05-11T23:56:00Z');
  assert.equal(status.elapsedMinutes, 4);
  assert.equal(status.remainingMinutes, 6);
  assert.equal(status.elapsed, false);
  assert.equal(status.declined, false);
});

test('#3186: one login declined and the other still pending keeps the full window (any pending login wins)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        declinedNoticeComment('coderabbitai[bot]', '2026-05-11T23:51:00Z'),
        // chatgpt-codex-connector[bot] never posts -- stays pending.
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 10,
      secondaryBotLogins: TWO_SECONDARY_LOGINS,
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const status = secondaryQuietWindowOf(summary);
  assert.equal(status.elapsed, false);
  assert.equal(status.declined, false);
  assert.equal(status.remainingMinutes, 6);
});

test('#3186: every configured login declining completes the wait immediately', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        declinedNoticeComment('coderabbitai[bot]', '2026-05-11T23:51:00Z'),
        declinedNoticeComment(
          'chatgpt-codex-connector[bot]',
          '2026-05-11T23:52:00Z',
        ),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
      secondaryBotLogins: TWO_SECONDARY_LOGINS,
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const status = secondaryQuietWindowOf(summary);
  assert.equal(status.elapsed, true);
  assert.equal(status.declined, true);
  assert.equal(status.remainingMinutes, 0);
  assert.ok(
    !(summary.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
});

test('#3186: one settled login and one declined login anchors on the settled login -- the decline never extends the wait', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        genuineReviewComment('coderabbitai[bot]', '2026-05-11T23:58:00Z'),
        // Posted LATER than the genuine review above, but a decline must
        // never push the anchor past the only genuinely settled login.
        declinedNoticeComment(
          'chatgpt-codex-connector[bot]',
          '2026-05-11T23:59:30Z',
        ),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
      secondaryBotLogins: TWO_SECONDARY_LOGINS,
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const status = secondaryQuietWindowOf(summary);
  assert.equal(status.anchorAt, '2026-05-11T23:58:00Z');
  // The settled buffer (5min, clamped from the configured 60min) applies,
  // not the full window.
  assert.equal(status.minutes, 5);
  assert.equal(status.configuredMinutes, 60);
  assert.equal(status.elapsedMinutes, 2);
  assert.equal(status.elapsed, false);
  assert.equal(status.remainingMinutes, 3);
  assert.equal(status.declined, false);
  const quiet = (summary.blockers as { gate: string; detail: string }[]).find(
    (blocker) => blocker.gate === 'secondary-quiet-window',
  );
  assert.match(
    quiet?.detail ?? '',
    /5 min settled-buffer of a 60 min configured window/,
  );
});

test('#3186: both logins settled anchors on the LATEST genuine review timestamp', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        genuineReviewComment('coderabbitai[bot]', '2026-05-11T23:58:00Z'),
        genuineReviewComment(
          'chatgpt-codex-connector[bot]',
          '2026-05-11T23:59:00Z',
        ),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
      secondaryBotLogins: TWO_SECONDARY_LOGINS,
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const status = secondaryQuietWindowOf(summary);
  assert.equal(status.anchorAt, '2026-05-11T23:59:00Z');
  assert.equal(status.minutes, 5);
  assert.equal(status.elapsedMinutes, 1);
  assert.equal(status.elapsed, false);
  assert.equal(status.remainingMinutes, 4);
  assert.equal(status.declined, false);
});

test('a secondary-bot comment posted after committedDate but before headObservedAt does not settle the quiet window (kurone-kito/idd-skill#3253)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        // Posted after the committer-supplied committedDate, but BEFORE
        // GitHub's own observed anchor -- must not count as covering the
        // current HEAD under the new anchor.
        genuineReviewComment('coderabbitai[bot]', '2026-05-11T23:51:00Z'),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 10,
      secondaryBotLogins: ['coderabbitai[bot]'],
      advisoryConvergenceHeadCommittedAt: '2026-05-11T23:50:00Z',
      advisoryConvergenceHeadObservedAt: '2026-05-11T23:55:00Z',
    },
  );
  const status = secondaryQuietWindowOf(summary);
  // Still pending: the comment lands before headObservedAt, so it does not
  // settle -- the full window applies, anchored on the fixture's own
  // effective activity ceiling, not the (too-early) comment.
  assert.equal(status.anchorAt, '2026-05-11T23:56:00Z');
  assert.equal(status.elapsedMinutes, 4);
  assert.equal(status.remainingMinutes, 6);
  assert.equal(status.elapsed, false);
  assert.equal(status.declined, false);
});

// #3196 (Copilot review): buildPreMergeReadinessSummary must keep accepting
// the legacy singular `secondaryBotLogin` option for existing direct callers
// that predate #3186's plural `secondaryBotLogins` option -- it must fold
// that one login's settlement into the quiet window exactly as before,
// never silently falling back to the unconfigured (always-full-window)
// shape.
test('#3196: buildPreMergeReadinessSummary still accepts the legacy singular secondaryBotLogin option', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const singularOption = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        genuineReviewComment('coderabbitai[bot]', '2026-05-11T23:58:00Z'),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
      secondaryBotLogin: 'coderabbitai[bot]',
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const pluralOption = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        genuineReviewComment('coderabbitai[bot]', '2026-05-11T23:58:00Z'),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
      secondaryBotLogins: ['coderabbitai[bot]'],
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  // Both forms fold the same single login's settlement identically -- the
  // singular option must not silently degrade to the unconfigured shape.
  assert.deepEqual(
    secondaryQuietWindowOf(singularOption),
    secondaryQuietWindowOf(pluralOption),
  );
  const status = secondaryQuietWindowOf(singularOption);
  assert.equal(status.anchorAt, '2026-05-11T23:58:00Z');
  assert.equal(status.minutes, 5);
  assert.equal(status.declined, false);
});

test('#3196: the plural secondaryBotLogins option wins over the legacy singular secondaryBotLogin when both are supplied', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        genuineReviewComment(
          'chatgpt-codex-connector[bot]',
          '2026-05-11T23:59:00Z',
        ),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 60,
      // The singular option names a login that never posts anything, so if
      // it wrongly took precedence the status would stay unsettled.
      secondaryBotLogin: 'my-custom-bot[bot]',
      secondaryBotLogins: ['chatgpt-codex-connector[bot]'],
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const status = secondaryQuietWindowOf(summary);
  assert.equal(status.anchorAt, '2026-05-11T23:59:00Z');
  assert.equal(status.declined, false);
});

// #3261: an identity with no completion recognizer at all must never get
// the short settled buffer, even when it posts a genuine-looking comment --
// the full configured window still applies, same as a login that never
// posts anything.
test('#3261: an unrecognized secondary-bot identity never gets the settled buffer -- the full configured window still applies', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        // No recognizer exists for this identity at all, so this can never
        // settle no matter what it posts.
        {
          author: { login: 'my-custom-bot[bot]' },
          body: 'Looks fine to me.',
          createdAt: '2026-05-11T23:51:00Z',
          updatedAt: '2026-05-11T23:51:00Z',
        },
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      secondaryQuietWindowMinutes: 10,
      secondaryBotLogins: ['my-custom-bot[bot]'],
      advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    },
  );
  const status = secondaryQuietWindowOf(summary);
  // Same anchor/elapsed/remaining as the never-posted pending case -- the
  // comment exists but its identity has no completion recognizer, so it
  // never anchors the settled buffer.
  assert.equal(status.anchorAt, '2026-05-11T23:56:00Z');
  assert.equal(status.minutes, 10);
  assert.equal(status.elapsedMinutes, 4);
  assert.equal(status.remainingMinutes, 6);
  assert.equal(status.elapsed, false);
  assert.equal(status.declined, false);
});

// #4467: the quiet window covers every non-primary advisory bot. These cases
// use this repository's own advisory configuration, with the window set to
// PT5M here so the test does not depend on the configured length.

const CODEX_LOGIN = 'chatgpt-codex-connector[bot]';
const CODERABBIT_LOGIN = 'coderabbitai[bot]';

function repositoryQuietWindowOptions() {
  const config = readJson('.github/idd/config.json') as {
    advisoryBotLogins: string[];
    advisoryWait: Record<string, unknown>;
  };
  return {
    advisoryBotLogins: config.advisoryBotLogins,
    primaryBotLogin: config.advisoryWait.primaryBotLogin as string | undefined,
    secondaryBotLogins: config.advisoryWait.secondaryBotLogin,
    secondaryQuietWindowMinutes: resolveAdvisorySecondaryQuietWindowMinutes({
      ...config,
      advisoryWait: { ...config.advisoryWait, secondaryQuietWindow: 'PT5M' },
    }),
    advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
  };
}

test('#4467: with this repository configuration, a Codex decline of the current HEAD does not complete the window while CodeRabbit is silent', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const comments = [
    ...fixture.input.comments,
    declinedNoticeComment(CODEX_LOGIN, '2026-05-11T23:51:00Z'),
  ];
  // The decline is recognized for the current HEAD, so the window holds only
  // because CodeRabbit is still pending.
  assert.deepEqual(
    computeSecondaryAdvisoryReviewSettlement(comments, {
      secondaryBotLogin: CODEX_LOGIN,
      headCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
      headSha: fixture.input.prHeadSha,
    }),
    { settled: false, settledAt: null, declined: true },
  );
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, comments },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      ...repositoryQuietWindowOptions(),
    },
  );
  const status = secondaryQuietWindowOf(summary);
  assert.equal(status.minutes, 5);
  // The full window, anchored on the activity ceiling inside the window.
  assert.equal(status.anchorAt, '2026-05-11T23:56:00Z');
  assert.equal(status.elapsedMinutes, 4);
  assert.equal(status.remainingMinutes, 1);
  assert.equal(status.elapsed, false);
  assert.equal(status.declined, false);
  assert.ok(
    (summary.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
});

test('#4467: with this repository configuration, a CodeRabbit decline no longer completes the window while Codex is silent', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        declinedNoticeComment(CODERABBIT_LOGIN, '2026-05-11T23:51:00Z'),
      ],
    },
    {
      ...fixture.options,
      includeDispositionEvidence: true,
      ...repositoryQuietWindowOptions(),
    },
  );
  const status = secondaryQuietWindowOf(summary);
  // Before #4467, CodeRabbit was the only window bot, so this decline
  // completed the wait at once (`declined: true`).
  assert.equal(status.anchorAt, '2026-05-11T23:56:00Z');
  assert.equal(status.elapsed, false);
  assert.equal(status.declined, false);
  assert.ok(
    (summary.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'secondary-quiet-window',
    ),
  );
});

test('#4467: an omitted advisoryBotLogins option gives the window the default bots and leaves the reported advisory-bot list empty', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const { advisoryBotLogins: _omitted, ...optionsWithoutAdvisoryBots } =
    fixture.options;
  const input = {
    ...fixture.input,
    comments: [
      ...fixture.input.comments,
      genuineReviewComment(CODERABBIT_LOGIN, '2026-05-11T23:51:00Z'),
    ],
  };
  const windowOptions = {
    includeDispositionEvidence: true,
    advisoryBotLoginsSource: 'none',
    secondaryQuietWindowMinutes: 5,
    secondaryBotLogins: [CODERABBIT_LOGIN],
    advisoryConvergenceHeadCommittedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
    advisoryConvergenceHeadObservedAt: TWO_SECONDARY_HEAD_COMMITTED_AT,
  };
  const omitted = buildPreMergeReadinessSummary(input, {
    ...optionsWithoutAdvisoryBots,
    ...windowOptions,
  });
  // Codex is in the default set and has not posted, so CodeRabbit's review
  // alone does not start the settled buffer.
  const omittedStatus = secondaryQuietWindowOf(omitted);
  assert.equal(omittedStatus.anchorAt, '2026-05-11T23:56:00Z');
  assert.equal(omittedStatus.elapsed, false);
  const omittedAckOnly = (
    omitted as {
      reviewCurrency: {
        live: { ackOnly: { advisoryBotLogins: string[]; source: string } };
      };
    }
  ).reviewCurrency.live.ackOnly;
  assert.deepEqual(omittedAckOnly.advisoryBotLogins, []);
  assert.equal(omittedAckOnly.source, 'none');

  // An explicit empty list leaves CodeRabbit as the only window bot, so its
  // review starts the settled buffer, as before #4467.
  const explicitEmpty = buildPreMergeReadinessSummary(input, {
    ...fixture.options,
    ...windowOptions,
  });
  const explicitEmptyStatus = secondaryQuietWindowOf(explicitEmpty);
  assert.equal(explicitEmptyStatus.anchorAt, '2026-05-11T23:51:00Z');
  assert.equal(explicitEmptyStatus.elapsed, true);
});

// #4875: a watermark that records its base is usable only when the caller
// can compare it with a known, non-empty live PR base. This check precedes
// head comparison; legacy six-field watermarks keep their old behavior.
test('a recorded review-watermark base must match a readable development-branch target before snapshot comparison', () => {
  const fixture = cleanFixtureWithRecordedBaseRef('main');
  const matching = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    developmentBranchTarget: {
      status: 'default',
      branch: 'main',
      baseRefName: 'main',
    },
  });
  const matchingCurrency = matching.reviewCurrency as Record<string, unknown>;
  assert.equal(matchingCurrency.comparisonRoute, 'proceed');
  assert.equal(matchingCurrency.comparisonReason, 'snapshot-current');

  const changedHead = '2'.repeat(40);
  const mismatched = buildPreMergeReadinessSummary(
    { ...fixture.input, prHeadSha: changedHead },
    {
      ...fixture.options,
      developmentBranchTarget: {
        status: 'default',
        branch: 'develop',
        baseRefName: 'develop',
      },
    },
  );
  const mismatchedCurrency = mismatched.reviewCurrency as Record<
    string,
    unknown
  >;
  assert.equal(mismatchedCurrency.comparisonRoute, 'return-to-e1');
  assert.equal(mismatchedCurrency.comparisonReason, 'base-ref');

  for (const target of [
    undefined,
    null,
    { status: 'default', baseRefName: '' },
  ]) {
    const options = {
      ...fixture.options,
      ...(target === undefined ? {} : { developmentBranchTarget: target }),
    };
    const refused = buildPreMergeReadinessSummary(fixture.input, options);
    assert.equal(
      (refused.reviewCurrency as Record<string, unknown>).comparisonReason,
      'base-ref',
    );
  }

  const legacy = readJson('fixtures/pre-merge-readiness/clean.json');
  const legacyChangedHead = buildPreMergeReadinessSummary(
    { ...legacy.input, prHeadSha: changedHead },
    {
      ...legacy.options,
      developmentBranchTarget: {
        status: 'default',
        branch: 'develop',
        baseRefName: 'develop',
      },
    },
  );
  assert.equal(
    (legacyChangedHead.reviewCurrency as Record<string, unknown>)
      .comparisonReason,
    'head-changed',
  );
});

// #2272: the development-branch-target gate is a fail-closed invariant
// distinct from every other pre-merge gate above -- absent entirely
// (unmigrated caller / every fixture above) adds no blocker at all,
// matching this file's own "every pre-#2272 caller unaffected" contract.
test('#2272: developmentBranchTarget omitted never adds a development-branch-target blocker (unmigrated caller, unchanged behavior)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const ready = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
  });
  assert.deepEqual(ready.blockers, computePreMergeReadinessBlockers(ready));
  assert.ok(
    !(ready.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'development-branch-target',
    ),
  );
  assert.equal('developmentBranchTarget' in ready, false);
});

test('#2272: a matching baseRefName never blocks (configured or default status)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  for (const status of ['configured', 'default']) {
    const summary = buildPreMergeReadinessSummary(fixture.input, {
      ...fixture.options,
      includeDispositionEvidence: true,
      developmentBranchTarget: {
        status,
        branch: 'develop',
        baseRefName: 'develop',
      },
    });
    assert.deepEqual(
      summary.blockers,
      computePreMergeReadinessBlockers(summary),
    );
    assert.ok(
      !(summary.blockers as { gate: string }[]).some(
        (blocker) => blocker.gate === 'development-branch-target',
      ),
    );
  }
});

test('#2272: a PR base branch that differs from the effective development branch blocks, even with every other gate green', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    developmentBranchTarget: {
      status: 'configured',
      branch: 'develop',
      baseRefName: 'main',
    },
  });
  assert.equal(summary.ready, false);
  assert.deepEqual(summary.blockers, computePreMergeReadinessBlockers(summary));
  const blocker = (summary.blockers as { gate: string; detail: string }[]).find(
    (item) => item.gate === 'development-branch-target',
  );
  assert.ok(blocker);
  assert.match(blocker.detail, /"main".*"develop"/);
});

test('#2272: an invalid developmentBranch policy value fails closed, ignoring any live default branch', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    developmentBranchTarget: {
      status: 'invalid',
      reason: 'developmentBranch must be a string',
      baseRefName: 'main',
    },
  });
  assert.equal(summary.ready, false);
  const blocker = (summary.blockers as { gate: string; detail: string }[]).find(
    (item) => item.gate === 'development-branch-target',
  );
  assert.ok(blocker);
  assert.match(blocker.detail, /invalid/);
});

test('#2272: an unavailable effective development branch (no policy, unread live default) fails closed', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    developmentBranchTarget: {
      status: 'unavailable',
      baseRefName: 'main',
    },
  });
  assert.equal(summary.ready, false);
  const blocker = (summary.blockers as { gate: string; detail: string }[]).find(
    (item) => item.gate === 'development-branch-target',
  );
  assert.ok(blocker);
  assert.match(blocker.detail, /could not be resolved/);
});

test('#2272: an empty-string developmentBranchTarget.status fails closed to unavailable, not a silent passthrough', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    developmentBranchTarget: {
      status: '',
      baseRefName: 'main',
    },
  });
  assert.equal(summary.ready, false);
  const blocker = (summary.blockers as { gate: string; detail: string }[]).find(
    (item) => item.gate === 'development-branch-target',
  );
  assert.ok(blocker);
  assert.match(blocker.detail, /could not be resolved/);
});

test('#2272: an unrecognized developmentBranchTarget.status fails closed even when branch coincidentally matches baseRefName', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = buildPreMergeReadinessSummary(fixture.input, {
    ...fixture.options,
    includeDispositionEvidence: true,
    developmentBranchTarget: {
      status: 'bogus',
      branch: 'main',
      baseRefName: 'main',
    },
  });
  assert.equal(summary.ready, false);
  const blocker = (summary.blockers as { gate: string; detail: string }[]).find(
    (item) => item.gate === 'development-branch-target',
  );
  assert.ok(blocker);
  assert.match(blocker.detail, /unrecognized/);
});

// ---------------------------------------------------------------------------
// #3298: closing-set / stray-commit-close merge gate.
//
// computeClosingSetEvidence (supersession-detection.mts) is the pure
// evidence computation collectPreMergeReadiness calls; these tests drive it
// directly with hand-built inputs, mirroring this file's own
// developmentBranchTarget tests immediately above. computePreMergeReadinessBlockers
// then rolls the resulting evidence into a `closing-set` blocker.
// ---------------------------------------------------------------------------

const CLOSING_SET_OWNER = 'kurone-kito';
const CLOSING_SET_REPO = 'idd-skill';
const CLOSING_SET_BASE_REF = 'main';

/** Minimal `computeClosingSetEvidence` options shared by every test below;
 * each test overrides only the fields its scenario cares about. */
function baseClosingSetOptions(): Parameters<
  typeof computeClosingSetEvidence
>[0] {
  return {
    expected: [7],
    closingIssuesReferences: [{ number: 7 }],
    owner: CLOSING_SET_OWNER,
    repo: CLOSING_SET_REPO,
    baseRefName: CLOSING_SET_BASE_REF,
    liveDefaultBranch: CLOSING_SET_BASE_REF,
    commits: [],
  };
}

/** A `pulls/{pr}/commits` REST-shaped entry, matching `PrCommitPayload`. */
function commitPayload(sha: string, message: string) {
  return { sha, commit: { message } };
}

/** Build the smallest report shape `computePreMergeReadinessBlockers` needs
 * to evaluate the `closing-set` gate alone, without every other gate's own
 * fail-closed defaults also adding unrelated blockers to the returned list
 * -- callers filter for `gate === 'closing-set'` rather than asserting the
 * full list. The parameter is intentionally looser than
 * `ReturnType<typeof computeClosingSetEvidence>` (a plain `status: string`
 * rather than the real enum) so the "unrecognized status" test below can
 * pass a value the real evidence function would never produce. */
function closingSetBlockers(
  closingSet:
    | (Omit<ReturnType<typeof computeClosingSetEvidence>, 'status'> & {
        status: string;
      })
    | undefined,
) {
  const report: Record<string, unknown> =
    closingSet === undefined ? {} : { closingSet };
  return computePreMergeReadinessBlockers(report).filter(
    (blocker) => blocker.gate === 'closing-set',
  );
}

test('closingSet: closingIssuesReferences equal to [claim-issue] and a clean commit message -> match, no blocker', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    commits: [commitPayload('a'.repeat(40), 'Closes #7')],
  });
  assert.equal(evidence.status, 'match');
  assert.deepEqual(evidence.extra, []);
  assert.deepEqual(evidence.missing, []);
  assert.deepEqual(evidence.strayCommitCloses, []);
  assert.deepEqual(closingSetBlockers(evidence), []);
});

test('closingSet: an extra closingIssuesReferences entry outside the deliberate set -> mismatch, blocker names the number', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [{ number: 7 }, { number: 8 }],
  });
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.extra, [8]);
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /extra/);
  assert.match(blockers[0].detail, /\b8\b/);
  assert.match(blockers[0].detail, /--closing-issues/);
});

test('closingSet: the claimed issue missing from closingIssuesReferences -> mismatch, blocker names the number', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [],
  });
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.missing, [7]);
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /missing/);
  assert.match(blockers[0].detail, /\b7\b/);
});

test('closingSet: a stray "Fixes #M" commit message outside the set -> mismatch, blocker names the sha and M; "Closes #N" for the claimed N is not a stray', () => {
  const strayCommit = commitPayload('deadbeef'.repeat(5), 'Fixes #99');
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    commits: [commitPayload('a'.repeat(40), 'Closes #7'), strayCommit],
  });
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.strayCommitCloses, [
    { sha: strayCommit.sha, issue: 99 },
  ]);
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, new RegExp(strayCommit.sha));
  assert.match(blockers[0].detail, /#99/);
});

test('closingSet: findStrayCommitCloses ignores a match against the expected set and reports each distinct stray number once per commit', () => {
  const strays = findStrayCommitCloses(
    [
      commitPayload('c1', 'Closes #7, and also fixes #10 and resolves #10'),
      commitPayload('c2', 'this also fixes #11'),
    ],
    [7],
  );
  assert.deepEqual(strays, [
    { sha: 'c1', issue: 10 },
    { sha: 'c2', issue: 11 },
  ]);
});

test('closingSet: --closing-issues N,M with matching references -> match; the same references without the flag -> mismatch naming --closing-issues', () => {
  const withFlag = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    expected: [7, 8],
    closingIssuesReferences: [{ number: 7 }, { number: 8 }],
  });
  assert.equal(withFlag.status, 'match');

  const withoutFlag = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    expected: [7],
    closingIssuesReferences: [{ number: 7 }, { number: 8 }],
  });
  assert.equal(withoutFlag.status, 'mismatch');
  const blockers = closingSetBlockers(withoutFlag);
  assert.match(blockers[0].detail, /--closing-issues/);
});

test('closingSet: --closing-issues combined with --claimless, or with a non-numeric entry, is a parseArgs usage error', () => {
  assert.throws(
    () => parseArgs(['--pr', '1', '--claimless', '--closing-issues', '7']),
    /--closing-issues cannot be combined with --claimless/,
  );
  assert.throws(
    () =>
      parseArgs([
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--closing-issues',
        '7,abc',
      ]),
    /invalid --closing-issues value/,
  );
  // An empty set is not a deliberate set (#4532): it is rejected here, so it
  // can never stand in for the closing set of a provisional source.
  for (const empty of ['', ',', ' ']) {
    assert.throws(
      () =>
        parseArgs([
          '--pr',
          '1',
          '--claim-issue',
          '7',
          '--closing-issues',
          empty,
        ]),
      /invalid --closing-issues value/,
      JSON.stringify(empty),
    );
  }
  const parsed = parseArgs([
    '--pr',
    '1',
    '--claim-issue',
    '7',
    '--closing-issues',
    '7,8',
  ]);
  assert.deepEqual(parsed.closingIssueNumbers, [7, 8]);
  // #4532: whether the set must include the claimed issue now depends on the
  // provisional read, so parsing alone accepts a set that omits it; the
  // collector tests below pin the usage error for an unbound claim.
  assert.deepEqual(
    parseArgs(['--pr', '1', '--claim-issue', '7', '--closing-issues', '8,9'])
      .closingIssueNumbers,
    [8, 9],
  );
});

test('closingSet: --claimless with a closing keyword in a commit message -> blocker', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    expected: [],
    closingIssuesReferences: [],
    commits: [commitPayload('a'.repeat(40), 'Closes #50')],
  });
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.strayCommitCloses, [
    { sha: 'a'.repeat(40), issue: 50 },
  ]);
  assert.equal(closingSetBlockers(evidence).length, 1);
});

test('closingSet: a base branch different from the live default branch -> skipped-non-default-branch, no blocker even with a genuine mismatch present', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    baseRefName: 'feature-branch',
    liveDefaultBranch: 'main',
    closingIssuesReferences: [{ number: 999 }],
    commits: [commitPayload('a'.repeat(40), 'Fixes #999')],
  });
  assert.equal(evidence.status, 'skipped-non-default-branch');
  assert.deepEqual(closingSetBlockers(evidence), []);
});

test('closingSet: an unreadable live default branch -> unavailable, blocker', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    liveDefaultBranch: null,
  });
  assert.equal(evidence.status, 'unavailable');
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /unavailable/);
});

// ---------------------------------------------------------------------------
// #4532: a provisional source stays outside the closing set. The collector
// passes `protectedSource` only for a bound provisional read; these tests
// drive the pure evidence computation with hand-built inputs.
// ---------------------------------------------------------------------------

/** A protected-source run: the source (7) is not in the deliberate set. */
function protectedClosingSetOptions(
  overrides: Partial<Parameters<typeof computeClosingSetEvidence>[0]> = {},
  bodyCloses: boolean | null = false,
): Parameters<typeof computeClosingSetEvidence>[0] {
  return {
    ...baseClosingSetOptions(),
    expected: [],
    closingIssuesReferences: [],
    protectedSource: { issue: 7, bodyCloses },
    ...overrides,
  };
}

test('closingSet protectedSource: a clean PR leaves the source out of the set and matches', () => {
  const evidence = computeClosingSetEvidence(
    protectedClosingSetOptions({
      commits: [commitPayload('a'.repeat(40), 'Refs #7')],
    }),
  );
  assert.deepEqual(evidence, {
    status: 'match',
    expected: [],
    actual: [],
    extra: [],
    missing: [],
    strayCommitCloses: [],
  });
  assert.deepEqual(closingSetBlockers(evidence), []);
});

test('closingSet protectedSource: the source is dropped from a caller-supplied set, so a reference to it is extra', () => {
  const evidence = computeClosingSetEvidence(
    protectedClosingSetOptions({
      expected: [7, 8],
      closingIssuesReferences: [{ number: 7 }, { number: 8 }],
    }),
  );
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.expected, [8]);
  assert.deepEqual(evidence.extra, [7]);
  assert.equal(closingSetBlockers(evidence).length, 1);

  // The other deliberate targets of a multi-issue PR still match exactly.
  const multi = computeClosingSetEvidence(
    protectedClosingSetOptions({
      expected: [8, 9],
      closingIssuesReferences: [{ number: 8 }, { number: 9 }],
    }),
  );
  assert.equal(multi.status, 'match');
  assert.deepEqual(multi.expected, [8, 9]);
});

test('closingSet protectedSource: a body that closes the source blocks even while closingIssuesReferences is still empty', () => {
  const evidence = computeClosingSetEvidence(
    protectedClosingSetOptions({}, true),
  );
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.actual, [7]);
  assert.deepEqual(evidence.extra, [7]);
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /\b7\b/);

  // Once GitHub registers the same reference the number is reported once.
  const registered = computeClosingSetEvidence(
    protectedClosingSetOptions(
      { closingIssuesReferences: [{ number: 7 }] },
      true,
    ),
  );
  assert.deepEqual(registered.actual, [7]);
  assert.deepEqual(registered.extra, [7]);
});

test('closingSet protectedSource: a registered closing reference alone blocks', () => {
  const evidence = computeClosingSetEvidence(
    protectedClosingSetOptions({ closingIssuesReferences: [{ number: 7 }] }),
  );
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.extra, [7]);
});

test('closingSet protectedSource: a commit that closes the source blocks in the bare, qualified, and URL forms, once per commit', () => {
  const shas = [
    '1'.repeat(40),
    '2'.repeat(40),
    '3'.repeat(40),
    '4'.repeat(40),
    '5'.repeat(40),
  ];
  const evidence = computeClosingSetEvidence(
    protectedClosingSetOptions({
      commits: [
        commitPayload(shas[0], 'fix: x\n\nCloses #7'),
        commitPayload(shas[1], 'fix: y\n\nFixes: kurone-kito/idd-skill#7'),
        commitPayload(
          shas[2],
          'fix: z\n\nResolves https://github.com/kurone-kito/idd-skill/issues/7',
        ),
        commitPayload(shas[3], 'fix: w\n\nCloses #7 and closes #7 again'),
        commitPayload(shas[4], 'fix: v\n\nFixes GH-7'),
      ],
    }),
  );
  assert.equal(evidence.status, 'mismatch');
  // The bare-form scan reports first and the other forms follow, each commit
  // once, so compare the set of commits rather than their order.
  assert.deepEqual(
    evidence.strayCommitCloses.map((stray) => stray.sha).sort(),
    [...shas].sort(),
  );
  assert.ok(evidence.strayCommitCloses.every((stray) => stray.issue === 7));
  assert.match(closingSetBlockers(evidence)[0].detail, /stray closing keyword/);

  // A commit that only references the source, or closes another repository's
  // issue of the same number, is not a close.
  const clean = computeClosingSetEvidence(
    protectedClosingSetOptions({
      commits: [
        commitPayload(shas[0], 'Refs #7'),
        commitPayload(shas[1], 'Closes other/repo#7'),
      ],
    }),
  );
  assert.equal(clean.status, 'match');
});

test('closingSet protectedSource: on a non-default base the source stays protected while every other number keeps the exemption', () => {
  const nonDefault = {
    baseRefName: 'feature-branch',
    liveDefaultBranch: 'main',
    closingIssuesReferences: [{ number: 999 }],
  };
  const clean = computeClosingSetEvidence(
    protectedClosingSetOptions({
      ...nonDefault,
      commits: [commitPayload('a'.repeat(40), 'Fixes #999')],
    }),
  );
  assert.equal(clean.status, 'skipped-non-default-branch');
  assert.deepEqual(closingSetBlockers(clean), []);

  const body = computeClosingSetEvidence(
    protectedClosingSetOptions(nonDefault, true),
  );
  assert.equal(body.status, 'mismatch');
  assert.deepEqual(body.extra, [7]);

  const commit = computeClosingSetEvidence(
    protectedClosingSetOptions({
      ...nonDefault,
      commits: [
        commitPayload('b'.repeat(40), 'Closes #7'),
        commitPayload('c'.repeat(40), 'Fixes #999'),
      ],
    }),
  );
  assert.equal(commit.status, 'mismatch');
  assert.deepEqual(commit.strayCommitCloses, [
    { sha: 'b'.repeat(40), issue: 7 },
  ]);
});

test('closingSet protectedSource: a registered reference to the source blocks on a non-default base, a malformed entry fails closed, and other numbers stay exempt', () => {
  const nonDefault = {
    baseRefName: 'feature-branch',
    liveDefaultBranch: 'main',
  };
  const registered = computeClosingSetEvidence(
    protectedClosingSetOptions({
      ...nonDefault,
      closingIssuesReferences: [{ number: 999 }, { number: 7 }],
    }),
  );
  assert.equal(registered.status, 'mismatch');
  assert.deepEqual(registered.actual, [7]);
  assert.deepEqual(registered.extra, [7]);
  assert.equal(closingSetBlockers(registered).length, 1);

  // The same entry in the same repository, written out in full, also blocks;
  // another repository's issue of the same number does not.
  const sameRepo = {
    number: 7,
    repository: {
      name: CLOSING_SET_REPO,
      owner: { login: CLOSING_SET_OWNER },
    },
  };
  assert.equal(
    computeClosingSetEvidence(
      protectedClosingSetOptions({
        ...nonDefault,
        closingIssuesReferences: [sameRepo],
      }),
    ).status,
    'mismatch',
  );
  assert.equal(
    computeClosingSetEvidence(
      protectedClosingSetOptions({
        ...nonDefault,
        closingIssuesReferences: [
          {
            number: 7,
            repository: { name: 'elsewhere', owner: { login: 'x' } },
          },
        ],
      }),
    ).status,
    'skipped-non-default-branch',
  );

  // A bare number entry, which a provider may pass through, is the same
  // repository and blocks.
  assert.equal(
    computeClosingSetEvidence(
      protectedClosingSetOptions({
        ...nonDefault,
        closingIssuesReferences: [7],
      }),
    ).status,
    'mismatch',
  );
  // A repository payload that cannot be read must not pass as another
  // repository's issue: this path ignores cross-repository numbers, so it
  // fails closed instead.
  for (const repository of [
    {},
    [],
    { name: CLOSING_SET_REPO },
    { name: CLOSING_SET_REPO, owner: {} },
    { name: '', owner: { login: CLOSING_SET_OWNER } },
    { name: CLOSING_SET_REPO, owner: [] },
    { name: '  ', owner: { login: CLOSING_SET_OWNER } },
    { name: CLOSING_SET_REPO, owner: { login: ' ' } },
  ]) {
    assert.equal(
      computeClosingSetEvidence(
        protectedClosingSetOptions({
          ...nonDefault,
          closingIssuesReferences: [{ number: 7, repository }],
        }),
      ).status,
      'unavailable',
      JSON.stringify(repository),
    );
  }
  for (const malformed of [
    [{}],
    [{ number: true }],
    [{ number: 999 }, {}],
    'not-an-array',
    null,
  ]) {
    assert.equal(
      computeClosingSetEvidence(
        protectedClosingSetOptions({
          ...nonDefault,
          closingIssuesReferences: malformed,
        }),
      ).status,
      'unavailable',
      JSON.stringify(malformed),
    );
  }
});

test('closingSet protectedSource: an unknown repository fails closed on either base, while an ordinary claim keeps its result', () => {
  for (const base of [
    {},
    { baseRefName: 'feature-branch', liveDefaultBranch: 'main' },
  ]) {
    for (const unknown of [
      { owner: '' },
      { repo: '' },
      { owner: ' ', repo: ' ' },
    ]) {
      assert.equal(
        computeClosingSetEvidence(
          protectedClosingSetOptions({ ...base, ...unknown }),
        ).status,
        'unavailable',
        JSON.stringify(unknown),
      );
    }
  }
  assert.equal(
    computeClosingSetEvidence({
      ...baseClosingSetOptions(),
      owner: '',
      repo: '',
    }).status,
    'match',
  );
});

test('closingSet protectedSource: a commit without a message fails closed on either base, while an ordinary claim keeps its result', () => {
  const unreadable = [
    commitPayload('a'.repeat(40), 'fix: x'),
    { sha: 'b'.repeat(40), commit: null },
    { sha: 'c'.repeat(40), commit: {} },
  ];
  for (const base of [
    {},
    { baseRefName: 'feature-branch', liveDefaultBranch: 'main' },
  ]) {
    for (const commits of [unreadable, [unreadable[1]], [unreadable[2]]]) {
      assert.equal(
        computeClosingSetEvidence(
          protectedClosingSetOptions({ ...base, commits }),
        ).status,
        'unavailable',
      );
    }
  }
  // Only a protected source reads this strictly: the ordinary result is as
  // before.
  assert.equal(
    computeClosingSetEvidence({
      ...baseClosingSetOptions(),
      commits: unreadable,
    }).status,
    'match',
  );
});

test('closingSet protectedSource: an unreadable body or commit list fails closed to unavailable on either base', () => {
  for (const base of [
    {},
    { baseRefName: 'feature-branch', liveDefaultBranch: 'main' },
  ]) {
    assert.equal(
      computeClosingSetEvidence(protectedClosingSetOptions(base, null)).status,
      'unavailable',
    );
    assert.equal(
      computeClosingSetEvidence(
        protectedClosingSetOptions({ ...base, commits: null }),
      ).status,
      'unavailable',
    );
    assert.equal(
      computeClosingSetEvidence(
        protectedClosingSetOptions({
          ...base,
          commits: Array.from({ length: 250 }, (_, index) =>
            commitPayload(String(index), 'chore: x'),
          ),
        }),
      ).status,
      'unavailable',
    );
  }
});

test('closingSet protectedSource: findCommitClosesForIssue reads the closing forms for one issue only', () => {
  const commits = [
    commitPayload('c1', 'Closes #7'),
    commitPayload('c2', 'closes: #7'),
    commitPayload('c3', 'Fixes O/R#7'),
    commitPayload('c4', 'Resolved http://ghe.example.com/o/r/issues/7'),
    commitPayload('c5', 'Closes #8'),
    commitPayload('c6', 'Closes #70'),
    commitPayload('c7', 'Closes x/y#7'),
    commitPayload('c8', 'Refs #7'),
    commitPayload('c9', 'Closes#7'),
    commitPayload('c10', ''),
    commitPayload('c11', 'Closes GH-7'),
    commitPayload('c12', 'Closes GH-70'),
    // A commit message is raw text: Markdown code and quotes have no meaning
    // there, so each of these still closes the issue.
    commitPayload('c13', 'docs: x\n\n> Closes #7'),
    commitPayload('c14', 'docs: x\n\n`Closes #7`'),
    commitPayload('c15', 'docs: x\n\n```\nCloses #7\n```'),
    commitPayload('c16', 'docs: x\r\n\r\nCloses #7\r\n'),
    commitPayload('c17', 'docs: x\n\nCloses\n#7'),
  ];
  assert.deepEqual(
    findCommitClosesForIssue(commits, 7, 'o', 'r').map((entry) => entry.sha),
    ['c1', 'c2', 'c3', 'c4', 'c11', 'c13', 'c14', 'c15', 'c16', 'c17'],
  );
  // Without a repository only the bare and GH-N forms can match.
  assert.deepEqual(
    findCommitClosesForIssue(commits, 7, '', '').map((entry) => entry.sha),
    ['c1', 'c2', 'c11', 'c13', 'c14', 'c15', 'c16', 'c17'],
  );
  assert.deepEqual(findCommitClosesForIssue(commits, 0, 'o', 'r'), []);
});

// Copilot review, PR #3353: an empty/missing `baseRefName` previously
// compared unequal to a non-empty `liveDefaultBranch` and fell through to
// `"skipped-non-default-branch"` -- reporting a successful exemption for a
// PR whose real base branch was never actually verified, instead of
// failing closed. `liveDefaultBranch` is deliberately a real, non-empty
// value here so the only unknown is `baseRefName` itself.
test('closingSet: an empty/missing baseRefName fails closed to unavailable, never a false skipped-non-default-branch exemption', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    baseRefName: '',
    liveDefaultBranch: 'main',
  });
  assert.equal(evidence.status, 'unavailable');
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /unavailable/);
});

// Copilot review, PR #3353: a missing/non-array closingIssuesReferences
// previously coerced to `[]`, silently treating "not verified" as "verified
// empty" -- under --claimless (expected: []), that let a genuinely unread
// closing-reference field report "match" instead of failing closed. Each
// case below pairs a non-array value with an empty `expected` (the
// --claimless shape) specifically because that is the one combination a
// naive `[]` coercion cannot be told apart from real, confirmed evidence.
for (const malformed of [null, undefined, 'not-an-array', 42, { number: 7 }]) {
  test(`closingSet: closingIssuesReferences ${JSON.stringify(malformed)} fails closed to unavailable, never a false "match" on unread evidence`, () => {
    const evidence = computeClosingSetEvidence({
      ...baseClosingSetOptions(),
      expected: [],
      closingIssuesReferences: malformed,
    });
    assert.equal(evidence.status, 'unavailable');
    const blockers = closingSetBlockers(evidence);
    assert.equal(blockers.length, 1);
    assert.match(blockers[0].detail, /unavailable/);
  });
}

test('closingSet: a failed commit-list read (null) -> unavailable, blocker', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    commits: null,
  });
  assert.equal(evidence.status, 'unavailable');
  assert.equal(closingSetBlockers(evidence).length, 1);
});

test('closingSet: a commit list hitting the REST 250-entry pagination cap -> unavailable, blocker', () => {
  const commits = Array.from({ length: 250 }, (_, index) =>
    commitPayload(String(index).padStart(40, '0'), 'Closes #7'),
  );
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    commits,
  });
  assert.equal(evidence.status, 'unavailable');
  assert.equal(closingSetBlockers(evidence).length, 1);
});

test('closingSet: a closingIssuesReferences entry for the same number in another repository counts as extra, not a match', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [
      {
        number: 7,
        repository: {
          name: 'other-repo',
          owner: { login: 'other-owner' },
        },
      },
    ],
  });
  assert.equal(evidence.status, 'mismatch');
  assert.deepEqual(evidence.extra, [7]);
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /extra/);
});

test('closingSet: a same-repository entry (repository field present, matching owner/repo) still matches normally', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [
      {
        number: 7,
        repository: {
          name: CLOSING_SET_REPO,
          owner: { login: CLOSING_SET_OWNER },
        },
      },
    ],
  });
  assert.equal(evidence.status, 'match');
});

// Copilot review, PR #3353: closingIssuesReferences is an unvalidated
// provider passthrough, so a malformed entry (no resolvable number, or a
// non-object repository field) previously fell through a silent `continue`,
// dropping it from the comparison entirely -- expected [7] plus
// [{ number: 7 }, {}] reported "match" even though the second entry was
// never actually verified as "nothing." Both cases now fail the whole
// result closed instead of silently ignoring the one bad entry.
test('closingSet: a malformed entry with no resolvable number fails the whole result closed, not just that entry', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [{ number: 7 }, {}],
  });
  assert.equal(evidence.status, 'unavailable');
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /unavailable/);
});

test('closingSet: a present but non-object repository field fails closed, never silently assumed same-repo', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [{ number: 7, repository: 'not-an-object' }],
  });
  assert.equal(evidence.status, 'unavailable');
  const blockers = closingSetBlockers(evidence);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /unavailable/);
});

test('closingSet: an explicit null repository field is still treated as "no repository info" (same-repo), not malformed', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    closingIssuesReferences: [{ number: 7, repository: null }],
  });
  assert.equal(evidence.status, 'match');
});

// Copilot review, PR #3353: `Number(true) === 1` -- a raw `{ number: true }`
// entry previously coerced to issue 1 and could match a real expected
// number, defeating the malformed-entry fail-closed check immediately
// above. Only a genuine `number`-typed value is ever accepted now.
test('closingSet: a boolean number field never coerces to a matching issue number', () => {
  const evidence = computeClosingSetEvidence({
    ...baseClosingSetOptions(),
    expected: [1],
    closingIssuesReferences: [{ number: true }],
  });
  assert.equal(evidence.status, 'unavailable');
});

test('computePreMergeReadinessBlockers: an absent closingSet adds no closing-set blocker (unmigrated caller / unit fixture)', () => {
  assert.deepEqual(closingSetBlockers(undefined), []);
});

// Copilot review, PR #3353: a present `closingSet: null` previously read as
// falsy and skipped the whole gate, same as a genuinely absent key -- since
// the schema requires this section, only `undefined` (the unmigrated-caller
// case above) may skip it; `null` must still reach `preMergeAsRecord`'s
// `{}` fallback and block as `unavailable`.
test('computePreMergeReadinessBlockers: a present closingSet: null still blocks as unavailable, unlike a genuinely absent key', () => {
  const blockers = computePreMergeReadinessBlockers({
    closingSet: null,
  }).filter((blocker) => blocker.gate === 'closing-set');
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /unavailable/);
});

test('computePreMergeReadinessBlockers: an unrecognized closingSet.status fails closed with a blocker', () => {
  const blockers = closingSetBlockers({
    status: 'bogus',
    expected: [7],
    actual: [],
    extra: [],
    missing: [],
    strayCommitCloses: [],
  });
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].detail, /unrecognized/);
});

// ---------------------------------------------------------------------------
// #3298: collectPreMergeReadiness wiring -- proves the hoisted, unconditional
// `listChangeRequestCommits` fetch (previously gated behind
// forcedHandoffEnabled) is actually caught and turned into `closingSet`
// evidence, not just that the pure evidence function handles a `null` input
// correctly (already covered directly above).
// ---------------------------------------------------------------------------

function closingSetSmokeFakePort(
  overrides: {
    closingIssuesReferences?: unknown[];
    throwOnCommits?: boolean;
    nonArrayCommits?: boolean;
  } = {},
): ProviderPort {
  const port = createFakeProviderAdapter({
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: overrides.closingIssuesReferences ?? [
          { number: 7 },
        ],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
  });
  if (overrides.throwOnCommits) {
    return {
      ...port,
      listChangeRequestCommits() {
        throw new Error('simulated commits-API failure');
      },
    };
  }
  if (overrides.nonArrayCommits) {
    // Copilot review, PR #3353: `listChangeRequestCommits` is declared
    // `unknown[]` on the port, but nothing enforces that at runtime -- a
    // non-conforming provider (or a malformed successful `gh` response)
    // could hand back something else entirely.
    return {
      ...port,
      listChangeRequestCommits() {
        return { notAnArray: true } as unknown as unknown[];
      },
    };
  }
  return port;
}

test('collectPreMergeReadiness: a throwing listChangeRequestCommits read fails closed to closingSet.status "unavailable" (not an uncaught crash)', () => {
  const port = closingSetSmokeFakePort({ throwOnCommits: true });
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as { status: string };
  assert.equal(closingSet.status, 'unavailable');
  assert.ok(
    (report.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'closing-set',
    ),
  );
});

test('collectPreMergeReadiness: a non-array listChangeRequestCommits response fails closed to closingSet.status "unavailable" instead of crashing', () => {
  const port = closingSetSmokeFakePort({ nonArrayCommits: true });
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as { status: string };
  assert.equal(closingSet.status, 'unavailable');
  assert.ok(
    (report.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'closing-set',
    ),
  );
});

test('collectPreMergeReadiness: a clean commit list and matching closingIssuesReferences collect to closingSet.status "match"', () => {
  const port = closingSetSmokeFakePort();
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as { status: string };
  assert.equal(closingSet.status, 'match');
  assert.ok(
    !(report.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'closing-set',
    ),
  );
});

// ---------------------------------------------------------------------------
// kurone-kito/idd-skill#3328: --claimless out-of-loop-authorized adoption.
// ---------------------------------------------------------------------------

const OUT_OF_LOOP_VIEWER_LOGIN = 'claude-ad242b1f';

function outOfLoopFakePort(
  overrides: {
    prComments?: ProviderComment[];
    closingIssueComments?: ProviderComment[];
  } = {},
): ProviderPort {
  return createFakeProviderAdapter({
    viewerLogin: OUT_OF_LOOP_VIEWER_LOGIN,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [{ number: 7 }],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
    comments: {
      1: overrides.prComments ?? [],
      7: overrides.closingIssueComments ?? [],
    },
  });
}

const OUT_OF_LOOP_ARGV = [
  '--pr',
  '1',
  '--claimless',
  '--owner',
  'o',
  '--repo',
  'r',
  '--now',
  '2026-08-01T00:00:00Z',
];

test('collectPreMergeReadiness: --claimless accepts a PR with a closing reference, no active claim, and a valid trusted out-of-loop marker (#3328)', () => {
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const port = outOfLoopFakePort({
    prComments: [
      {
        id: 1,
        body: markerBody,
        createdAt: '2026-07-01T00:00:01Z',
        updatedAt: '2026-07-01T00:00:01Z',
        authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
        lastEditedAt: null,
      },
    ],
    closingIssueComments: [],
  });
  const report = collectPreMergeReadiness(
    OUT_OF_LOOP_ARGV,
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as {
    status: string;
    missing: number[];
  };
  assert.equal(closingSet.status, 'match');
  assert.deepEqual(closingSet.missing, []);
  assert.ok(
    !(report.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'closing-set',
    ),
  );
});

test('collectPreMergeReadiness: --claimless still refuses the same PR without a valid out-of-loop marker (#2017 regression)', () => {
  const port = outOfLoopFakePort({ prComments: [], closingIssueComments: [] });
  assert.throws(
    () =>
      collectPreMergeReadiness(
        OUT_OF_LOOP_ARGV,
        () => port,
        () => ({}),
      ),
    /--claimless requires a PR with no closingIssuesReferences, or a valid out-of-loop marker/,
  );
});

test('collectPreMergeReadiness: --claimless refuses a closing reference whose issue has an active claim, even with a valid marker (#3328)', () => {
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const port = outOfLoopFakePort({
    prComments: [
      {
        id: 1,
        body: markerBody,
        createdAt: '2026-07-01T00:00:01Z',
        updatedAt: '2026-07-01T00:00:01Z',
        authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
        lastEditedAt: null,
      },
    ],
    closingIssueComments: [
      {
        id: 2,
        body: `<!-- claimed-by: other-agent clm-1 supersedes: none 2026-07-01T00:00:00Z branch: issue/7-x -->\n\n_other-agent: issue claim — IDD automation marker. Do not edit._`,
        createdAt: '2026-07-01T00:00:00Z',
        updatedAt: '2026-07-01T00:00:00Z',
        authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
        lastEditedAt: null,
      },
    ],
  });
  assert.throws(
    () =>
      collectPreMergeReadiness(
        OUT_OF_LOOP_ARGV,
        () => port,
        () => ({}),
      ),
    /active claim state is present/,
  );
});

test('collectPreMergeReadiness: --claimless still refuses a PR whose only closing reference is cross-repo, even with a valid marker (C1 critique regression guard)', () => {
  // A same-repo-only extraction fed straight to the classifier would
  // otherwise silently read this as "no closing references" (the #2017
  // claimless case), accepting --claimless with no marker required --
  // the pre-#3328 code always refused ANY non-empty raw
  // closingIssuesReferences regardless of repo. Confirms
  // resolveClosingIssueNumbersForClassifier's null (unreadable) signal
  // actually reaches this end-to-end path.
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const port = createFakeProviderAdapter({
    viewerLogin: OUT_OF_LOOP_VIEWER_LOGIN,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [
          {
            number: 5,
            repository: { name: 'other-repo', owner: { login: 'other-owner' } },
          },
        ],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
    comments: {
      1: [
        {
          id: 1,
          body: markerBody,
          createdAt: '2026-07-01T00:00:01Z',
          updatedAt: '2026-07-01T00:00:01Z',
          authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
          lastEditedAt: null,
        },
      ],
    },
  });
  assert.throws(
    () =>
      collectPreMergeReadiness(
        OUT_OF_LOOP_ARGV,
        () => port,
        () => ({}),
      ),
    /closing issue references are unreadable/,
  );
});

test('collectPreMergeReadiness: --claimless still refuses when a collaborator-trusted claim lives only on the closing issue, not the PR (C1 critique round 2 regression guard)', () => {
  // The claimed path's own collaborator-trust auto-discovery scans both
  // the PR's comments and the claimed issue's comments -- but under
  // --claimless, the (nonexistent) "claimed issue" comments are always
  // [], so before this fix a collaborator whose only claim comment lived
  // on the CLOSING issue was invisible to trustedMarkerLogins, letting a
  // valid out-of-loop marker silently override their real active claim.
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const port = createFakeProviderAdapter({
    viewerLogin: OUT_OF_LOOP_VIEWER_LOGIN,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [{ number: 7 }],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
    collaboratorPermissions: {
      'collab-user': {
        outcome: 'found',
        permission: 'write',
        roleName: 'write',
      },
    },
    comments: {
      1: [
        {
          id: 1,
          body: markerBody,
          createdAt: '2026-07-01T00:00:01Z',
          updatedAt: '2026-07-01T00:00:01Z',
          authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
          lastEditedAt: null,
        },
      ],
      7: [
        {
          id: 2,
          body: '<!-- claimed-by: collab-agent clm-collab supersedes: none 2026-07-01T00:00:00Z branch: issue/7-x -->\n\n_collab-agent: issue claim — IDD automation marker. Do not edit._',
          createdAt: '2026-07-01T00:00:00Z',
          updatedAt: '2026-07-01T00:00:00Z',
          authorLogin: 'collab-user',
          lastEditedAt: null,
        },
      ],
    },
  });
  assert.throws(
    () =>
      collectPreMergeReadiness(
        OUT_OF_LOOP_ARGV,
        () => port,
        () => ({ markerTrust: { allowCollaboratorMarkers: true } }),
      ),
    /active claim state is present/,
  );
});

test('collectPreMergeReadiness: --claimless refuses a PR whose closingIssuesReferences field is unreadable (non-array), even with a valid marker (Copilot review, PR #3421)', () => {
  // A non-array closingIssuesReferences must not silently read as "no
  // closing references" (the ordinary #2017 claimless fast path) --
  // that would skip classification entirely and accept --claimless with
  // no marker required for a PR whose closing-reference field could not
  // even be read.
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const port = createFakeProviderAdapter({
    viewerLogin: OUT_OF_LOOP_VIEWER_LOGIN,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        // Malformed on purpose: a real `gh pr view` failure mode this
        // repo has seen elsewhere (a non-array where an array was
        // expected), not a valid closingIssuesReferences shape.
        closingIssuesReferences: null as unknown as unknown[],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
    comments: {
      1: [
        {
          id: 1,
          body: markerBody,
          createdAt: '2026-07-01T00:00:01Z',
          updatedAt: '2026-07-01T00:00:01Z',
          authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
          lastEditedAt: null,
        },
      ],
    },
  });
  assert.throws(
    () =>
      collectPreMergeReadiness(
        OUT_OF_LOOP_ARGV,
        () => port,
        () => ({}),
      ),
    /closing issue references are unreadable/,
  );
});

test('collectPreMergeReadiness: --claimless refuses a PR with a mix of same-repo and cross-repo closing references, even with a valid marker (Copilot review, PR #3421)', () => {
  // A partial same-repo match must not silently drop the unresolved
  // cross-repo entry and proceed on the resolved subset alone -- the
  // dropped entry's own claim state (unknowable to this repo) was never
  // checked.
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const port = createFakeProviderAdapter({
    viewerLogin: OUT_OF_LOOP_VIEWER_LOGIN,
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [
          { number: 7 },
          {
            number: 5,
            repository: { name: 'other-repo', owner: { login: 'other-owner' } },
          },
        ],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
    comments: {
      1: [
        {
          id: 1,
          body: markerBody,
          createdAt: '2026-07-01T00:00:01Z',
          updatedAt: '2026-07-01T00:00:01Z',
          authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
          lastEditedAt: null,
        },
      ],
      7: [],
    },
  });
  assert.throws(
    () =>
      collectPreMergeReadiness(
        OUT_OF_LOOP_ARGV,
        () => port,
        () => ({}),
      ),
    /closing issue references are unreadable/,
  );
});

// ---------------------------------------------------------------------------
// #3269: selectAdvisoryThreadCommentIdsEditedAfterDisposition /
// attachReviewThreadCommentEditHistories -- the two pure protocol-helpers.mts
// functions the collector-level tests below exercise indirectly through
// collectPreMergeReadiness. Tested directly here too, in isolation from the
// full CLI/fake-port plumbing.
// ---------------------------------------------------------------------------

test('selectAdvisoryThreadCommentIdsEditedAfterDisposition: selects only advisory-bot comments edited after their thread disposition (#3269)', () => {
  const threads = [
    {
      id: 'RT_candidate',
      isResolved: true,
      comments: {
        nodes: [
          {
            id: 'c-candidate',
            author: { login: 'coderabbitai' },
            createdAt: '2026-09-20T05:00:00Z',
            updatedAt: '2026-09-20T09:00:00Z',
            lastEditedAt: '2026-09-20T08:00:00Z',
            body: 'finding',
          },
          {
            author: { login: 'kurone-kito' },
            createdAt: '2026-09-20T07:00:00Z',
            updatedAt: '2026-09-20T07:00:00Z',
            body: '**Accepted** — fixed.',
          },
        ],
      },
    },
    {
      // No disposition at all -- nothing anchors "after the disposition".
      id: 'RT_no_disposition',
      isResolved: false,
      comments: {
        nodes: [
          {
            id: 'c-no-disposition',
            author: { login: 'coderabbitai' },
            createdAt: '2026-09-20T05:00:00Z',
            updatedAt: '2026-09-20T09:00:00Z',
            lastEditedAt: '2026-09-20T08:00:00Z',
            body: 'finding',
          },
        ],
      },
    },
  ];
  const ids = selectAdvisoryThreadCommentIdsEditedAfterDisposition(threads, {
    isDispositionAuthor: (login) => login === 'kurone-kito',
    advisoryBotLogins: ['coderabbitai[bot]'],
  });
  assert.deepEqual(ids, ['c-candidate']);
});

test('attachReviewThreadCommentEditHistories: returns the input array unchanged (same reference) when nothing matches (#3269)', () => {
  const threads = [
    {
      id: 'RT_1',
      isResolved: true,
      comments: {
        nodes: [
          {
            id: 'c1',
            author: { login: 'x' },
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            body: '',
          },
        ],
      },
    },
  ];
  assert.equal(attachReviewThreadCommentEditHistories(threads, []), threads);
  assert.equal(
    attachReviewThreadCommentEditHistories(threads, [
      { commentId: 'no-match', totalCount: 0, edits: [] },
    ]),
    threads,
  );
});

test('attachReviewThreadCommentEditHistories: attaches a matching history onto the correct comment by id (#3269)', () => {
  const threads = [
    {
      id: 'RT_1',
      isResolved: true,
      comments: {
        nodes: [
          {
            id: 'c1',
            author: { login: 'coderabbitai' },
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            body: 'finding',
          },
        ],
      },
    },
  ];
  const history = {
    commentId: 'c1',
    totalCount: 1,
    edits: [
      {
        editedAt: '2026-01-01T00:00:00Z',
        diff: 'finding',
        editorLogin: 'coderabbitai',
        deletedAt: null,
      },
    ],
  };
  const enriched = attachReviewThreadCommentEditHistories(threads, [history]);
  assert.deepEqual(
    (
      enriched[0].comments as {
        nodes: { userContentEdits?: unknown }[];
      }
    ).nodes[0].userContentEdits,
    { totalCount: 1, edits: history.edits },
  );
});

// ---------------------------------------------------------------------------
// #3269: collectPreMergeReadiness wiring -- the bounded second-pass
// getReviewThreadCommentUserContentEdits fetch is requested ONLY for
// advisory-bot thread comments whose lastEditedAt postdates their thread's
// disposition, never for every edited comment.
// ---------------------------------------------------------------------------

function editHistorySelectionFixture(): {
  fixture: FakeProviderFixture;
  port: ProviderPort;
} {
  const fixture: FakeProviderFixture = {
    viewerLogin: 'kurone-kito',
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: {
      1: [
        {
          // A resolved thread with a disposition AND an advisory-bot
          // comment edited after it -- the only real candidate.
          id: 'RT_candidate',
          isResolved: true,
          comments: [
            {
              id: 'PRRC_candidate',
              body: '**Potential issue**: needs a null check.',
              createdAt: '2026-09-20T05:00:00Z',
              updatedAt: '2026-09-20T09:00:00Z',
              authorLogin: 'coderabbitai',
              pullRequestReviewId: null,
              lastEditedAt: '2026-09-20T08:00:00Z',
            },
            {
              id: 'PRRC_candidate_disposition',
              body: '**Accepted** — fixed.',
              createdAt: '2026-09-20T07:00:00Z',
              updatedAt: '2026-09-20T07:00:00Z',
              authorLogin: 'kurone-kito',
              pullRequestReviewId: null,
              lastEditedAt: null,
            },
          ],
        },
        {
          // An UNRESOLVED thread with no disposition at all -- nothing
          // anchors "after the disposition", so no candidate here even
          // though the bot comment is edited.
          id: 'RT_no_disposition',
          isResolved: false,
          comments: [
            {
              id: 'PRRC_no_disposition',
              body: '**Nit**: rename this.',
              createdAt: '2026-09-20T05:00:00Z',
              updatedAt: '2026-09-20T09:00:00Z',
              authorLogin: 'coderabbitai',
              pullRequestReviewId: null,
              lastEditedAt: '2026-09-20T08:00:00Z',
            },
          ],
        },
        {
          // A resolved thread with a disposition, but the edited comment
          // is HUMAN-authored -- not a configured advisory bot, so it is
          // never selected either.
          id: 'RT_human_edit',
          isResolved: true,
          comments: [
            {
              id: 'PRRC_human',
              body: 'please fix this too',
              createdAt: '2026-09-20T05:00:00Z',
              updatedAt: '2026-09-20T09:00:00Z',
              authorLogin: 'a-human-reviewer',
              pullRequestReviewId: null,
              lastEditedAt: '2026-09-20T08:00:00Z',
            },
            {
              id: 'PRRC_human_disposition',
              body: '**Accepted** — fixed.',
              createdAt: '2026-09-20T06:00:00Z',
              updatedAt: '2026-09-20T06:00:00Z',
              authorLogin: 'kurone-kito',
              pullRequestReviewId: null,
              lastEditedAt: null,
            },
          ],
        },
        {
          // A resolved thread with a disposition and an advisory-bot
          // comment edited BEFORE it -- not "after the disposition", so
          // not selected either.
          id: 'RT_edited_before_disposition',
          isResolved: true,
          comments: [
            {
              id: 'PRRC_edited_before',
              body: '**Potential issue**: needs a null check.',
              createdAt: '2026-09-20T04:00:00Z',
              updatedAt: '2026-09-20T04:30:00Z',
              authorLogin: 'coderabbitai',
              pullRequestReviewId: null,
              lastEditedAt: '2026-09-20T04:30:00Z',
            },
            {
              id: 'PRRC_edited_before_disposition',
              body: '**Accepted** — fixed.',
              createdAt: '2026-09-20T05:00:00Z',
              updatedAt: '2026-09-20T05:00:00Z',
              authorLogin: 'kurone-kito',
              pullRequestReviewId: null,
              lastEditedAt: null,
            },
          ],
        },
      ],
    },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-09-20T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
  };
  return { fixture, port: createFakeProviderAdapter(fixture) };
}

test('collectPreMergeReadiness requests userContentEdits only for advisory-bot thread comments edited after their thread disposition (#3269)', () => {
  const { fixture, port } = editHistorySelectionFixture();
  collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claimless',
      '--owner',
      'o',
      '--repo',
      'r',
      '--advisory-bot-logins',
      'coderabbitai[bot]',
      '--now',
      '2026-09-21T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  assert.deepEqual(fixture.requestedReviewThreadCommentEditHistoryIds, [
    ['PRRC_candidate'],
  ]);
});

test('collectPreMergeReadiness degrades to no enrichment (still reports the thread missing) when the userContentEdits fetch fails (#3269)', () => {
  const { fixture, port } = editHistorySelectionFixture();
  fixture.reviewThreadCommentUserContentEditsFails = true;
  // Must not throw -- the collector's own try/catch degrades to no
  // enrichment rather than failing this whole collection.
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claimless',
      '--owner',
      'o',
      '--repo',
      'r',
      '--advisory-bot-logins',
      'coderabbitai[bot]',
      '--now',
      '2026-09-21T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const dispositionEvidence = report.dispositionEvidence as {
    missingThreadCount: number;
  };
  // RT_candidate's finding still has no verified edit history (the fetch
  // failed) -- its lastEditedAt-bumped updatedAt still postdates the
  // disposition, so the thread still blocks.
  assert.ok(dispositionEvidence.missingThreadCount >= 1);
});

// ---------------------------------------------------------------------------
// kurone-kito/idd-skill#2911: stale-self-waiver merge blocker.
//
// Re-implements (properly, this time) the blocker PR #2895 added and then
// reverted across three commits (9ecc9954/863c5249/337f4369) after three
// more review rounds each found a new correctness/trust defect. Each test
// below is named for the specific finding/constraint it pins so a future
// edit that regresses one of them fails loudly and specifically, rather
// than as an opaque diff against a hand-built fixture.
// ---------------------------------------------------------------------------

const SELF_WAIVER_HEAD_SHA = '1111111111111111111111111111111111111111';

function selfWaiverInputBase(): PreMergeReadinessInput {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  return withAdvisoryConvergenceRequiredCheck(fixture);
}

function withSelfWaiverCheckState(
  input: PreMergeReadinessInput,
  state: string,
  completedAt?: string,
): PreMergeReadinessInput {
  const checks = (input.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? completedAt === undefined
        ? { name: check.name, state }
        : // kurone-kito/idd-skill#2911 (Codex review, PR #2915, P1):
          // also pins `startedAt` to `completedAt` here -- the base
          // fixture's own `startedAt` (from
          // `withAdvisoryConvergenceRequiredCheck`) is a fixed value
          // unrelated to any given test's own `completedAt`, and once
          // `passingStartedAtMs` became a real comparison anchor (see
          // that variable's own doc comment), an unrelated leftover
          // `startedAt` could silently change a test's outcome. Callers
          // that need a genuinely distinct `startedAt`/`completedAt`
          // pair (to exercise that exact race) build their own check
          // object directly instead of using this helper.
          { ...check, state, completedAt, startedAt: completedAt }
      : check,
  );
  return { ...input, checks };
}

function selfWaiverMarkerComment(payload: {
  id: string;
  claimId: string;
  expiresAt: string;
  runId: string;
  createdAt: string;
}) {
  return {
    id: payload.id,
    author: { login: 'github-actions[bot]' },
    body: renderExternalCheckWaiverComment({
      agentId: 'idd-advisory-convergence-self-waiver',
      claimId: payload.claimId,
      headSha: SELF_WAIVER_HEAD_SHA,
      checkSelector: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
      expiresAt: payload.expiresAt,
      runId: payload.runId,
    }),
    createdAt: payload.createdAt,
    updatedAt: payload.createdAt,
    // #3246: unedited by construction -- these fixtures model a
    // freshly-posted marker, never a rewritten one.
    lastEditedAt: null,
  };
}

function selfWaiverOptions(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  return {
    ...fixture.options,
    includeDispositionEvidence: true,
    touchesSelfReferentialAllowlist: true,
    ...overrides,
  };
}

function selfWaiverBlockers(summary: unknown) {
  return (
    (summary as { blockers: unknown }).blockers as {
      gate: string;
      detail: string;
    }[]
  ).filter(
    (blocker) =>
      blocker.gate === 'ci' &&
      /self-referential-bootstrap-auto/.test(blocker.detail),
  );
}

function staleSelfWaiverOf(summary: unknown): {
  stale: boolean;
  checkSelector: string;
  reason: 'expired' | 'wrong-claim' | null;
  expiresAt: string;
  waiverClaimId: string;
} {
  return (summary as { staleSelfWaiver: unknown })
    .staleSelfWaiver as ReturnType<typeof staleSelfWaiverOf>;
}

function claimIdentityInstalledAtOf(summary: unknown): string {
  return (summary as { claimIdentityInstalledAt: string })
    .claimIdentityInstalledAt;
}

function activeClaimCreatedAtOf(summary: unknown): string {
  return (summary as { claim: { activeClaim: { createdAt: string } } }).claim
    .activeClaim.createdAt;
}

test('#2911 finding 1/round 12: an expired, run-verified self-referential marker blocks a currently-passing check with no rerun since', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'expired');
  assert.equal(selfWaiverBlockers(summary).length, 1);
  assert.deepEqual(
    (summary as { blockers: unknown }).blockers,
    computePreMergeReadinessBlockers(summary as Record<string, unknown>),
  );
});

// #2919: `workflowName` alone is only the workflow YAML's `name:` display
// string, which a DIFFERENT workflow file can declare identically -- this
// issue's own Background documents this repository's own
// `idd-advisory-convergence.yml` running two simultaneous instances during
// its Phase 1 transition window. Widening the producer key to also
// consider `workflowPath` must not regress the #2911 finding-1 scenario
// above when the checker's own live instance carries its REAL path.
test('#2919: an expired, run-verified self-referential marker still blocks when the checker check-run carries the REAL workflow path', () => {
  const base = selfWaiverInputBase();
  const checks = (base.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? {
          ...check,
          state: 'SUCCESS',
          completedAt: '2026-05-11T23:25:00Z',
          startedAt: '2026-05-11T23:25:00Z',
          type: 'check-run',
          workflowName: 'IDD advisory-convergence gate',
          workflowPath: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
        }
      : check,
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired-real-path',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, checks, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'expired');
});

// #2919 (this issue's own motivating vulnerability): a decoy check-run
// sharing `name`/`type`/`workflowName` with the real checker but sourced
// from a DIFFERENT workflow FILE must never be treated as the checker's
// own candidate -- it is excluded from `selfConvergenceProducerCandidates`
// entirely, so the (here, otherwise-genuine) expired marker never gets a
// real checker instance to evaluate against and the blocker does not fire
// from this decoy's state.
test('#2919: a decoy checker check-run sourced from a DIFFERENT workflow FILE is excluded as a candidate even though it shares name/type/workflowName', () => {
  const base = selfWaiverInputBase();
  const checks = (base.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? {
          ...check,
          state: 'SUCCESS',
          completedAt: '2026-05-11T23:25:00Z',
          startedAt: '2026-05-11T23:25:00Z',
          type: 'check-run',
          workflowName: 'IDD advisory-convergence gate',
          workflowPath: '.github/workflows/some-other-workflow.yml',
        }
      : check,
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired-decoy-path',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, checks, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

// #2919 (Copilot review, PR #2921): `selfConvergenceRawInstances` now
// case-normalizes `check.state` to uppercase before the
// `CHECK_PASS_EQUIVALENT_STATES` pass-equivalent filter (matching
// `summarizeRequiredChecks`'s own normalization, which has already run by
// the time `ci.status` is computed) -- without it, a lowercase live
// `state` would make that filter find zero candidates and silently skip
// this blocker even while `ci.status` reads passing. Real GitHub GraphQL
// enums are already uppercase, so this regresses only under a
// non-GraphQL caller/fixture; pin it directly so removing the
// normalization cannot silently reopen the gap.
test('#2919: an expired, run-verified self-referential marker still blocks when the checker check-run reports a lowercase state', () => {
  const base = selfWaiverInputBase();
  const checks = (base.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? {
          ...check,
          state: 'success',
          completedAt: '2026-05-11T23:25:00Z',
          startedAt: '2026-05-11T23:25:00Z',
          type: 'check-run',
          workflowName: 'IDD advisory-convergence gate',
        }
      : check,
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired-lowercase-state',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, checks, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'expired');
});

test('#2911 finding 2/round 13: a genuine rerun completing AFTER the expired marker clears the blocker', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:45:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired-then-rerun',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911 acceptance criterion 2 (round 13 commit promised, never implemented -- git show 863c5249): a fresh rerun covered by a DIFFERENT, currently-valid self-referential marker clears the blocker even though an older marker already expired', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:20:00Z',
  );
  const staleMarker = selfWaiverMarkerComment({
    id: 'self-waiver-stale',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T22:00:00Z',
  });
  const coveringMarker = selfWaiverMarkerComment({
    id: 'self-waiver-covering',
    claimId: 'claim-123',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '5555',
    createdAt: '2026-05-11T23:15:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...base,
      comments: [...(base.comments ?? []), staleMarker, coveringMarker],
    },
    selfWaiverOptions({
      autoWaiverRunVerified: { '4242': true, '5555': true },
    }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911 finding 3/round 14: a wrongClaim self-referential marker blocks when the check completed before the current claim identity was installed', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:10:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-wrong-claim-before',
    claimId: 'some-other-claim',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(claimIdentityInstalledAtOf(summary), '2026-05-11T23:20:00Z');
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'wrong-claim');
  assert.equal(selfWaiverBlockers(summary).length, 1);
});

test('#2911 finding 3/round 14: the same wrongClaim marker does not block once the check completed after the current claim identity was installed', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-wrong-claim-after',
    claimId: 'some-other-claim',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911 finding 4/round 15 (Codex P1): the deduplicated NEWEST check instance governs, not a raw first match over a multi-instance list', () => {
  const inputWithHelper = selfWaiverInputBase();
  const checks = [
    // Older instance listed FIRST: if a naive .find()/first-match picked
    // this one, its completedAt would land inside the stale marker's own
    // window and wrongly block.
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:20:00Z',
    },
    // Newer instance (a genuine rerun), deduplicated-selected as "latest":
    // completed AFTER the stale marker's own expiry, so it must NOT block.
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:50:00Z',
    },
    ...(inputWithHelper.checks ?? []).filter(
      (check) => check.name !== DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
    ),
  ];
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-dedup',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T22:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...inputWithHelper,
      checks,
      comments: [...(inputWithHelper.comments ?? []), marker],
    },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911 dedup-rewrite asymmetry: a still-PENDING newest instance wins dedup over an older SUCCESS, so the pass-equivalent check never even runs', () => {
  const inputWithHelper = selfWaiverInputBase();
  const checks = [
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:20:00Z',
    },
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'PENDING',
    },
    ...(inputWithHelper.checks ?? []).filter(
      (check) => check.name !== DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
    ),
  ];
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-pending-dedup',
    claimId: 'claim-123',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '4242',
    createdAt: '2026-05-11T22:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...inputWithHelper,
      checks,
      comments: [...(inputWithHelper.comments ?? []), marker],
    },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test('#2911 dedup-rewrite asymmetry (documented, intentional): a SUCCESS selected instance with an unparseable completedAt still fails closed to stale', () => {
  const base = withSelfWaiverCheckState(selfWaiverInputBase(), 'SUCCESS');
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-unparseable-completed-at',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T22:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'expired');
});

test('#2911 finding 5/round 15 (Codex P2): a same-claim heartbeat after the rerun moves activeClaim.createdAt forward, but claimIdentityInstalledAt stays anchored on the original claim and never false-positives', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:00:00Z',
  );
  const claimEvents = [
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        supersedes: 'none',
        timestamp: '2026-05-11T22:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T22:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        supersedes: 'none',
        timestamp: '2026-05-11T23:50:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T23:50:00Z',
      author: { login: 'kurone-kito' },
    },
  ];
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-heartbeat',
    claimId: 'some-other-claim',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '4242',
    createdAt: '2026-05-11T21:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...base,
      claimEvents,
      comments: [...(base.comments ?? []), marker],
    },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': true } }),
  );
  // The mutable heartbeat clock moved to 23:50; the non-mutable transition
  // anchor must stay at the original 22:00 claim.
  assert.equal(activeClaimCreatedAtOf(summary), '2026-05-11T23:50:00Z');
  assert.equal(claimIdentityInstalledAtOf(summary), '2026-05-11T22:00:00Z');
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test('#2911 claim-identity transition anchor: a release followed by a fresh re-claim moves claimIdentityInstalledAt to the re-claim, not the original claim or the release', () => {
  const claimEvents = [
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        supersedes: 'none',
        timestamp: '2026-05-11T20:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T20:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderUnclaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        timestamp: '2026-05-11T21:00:00Z',
      }),
      createdAt: '2026-05-11T21:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli-2',
        claimId: 'claim-456',
        supersedes: 'none',
        timestamp: '2026-05-11T22:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T22:00:00Z',
      author: { login: 'kurone-kito' },
    },
  ];
  const base = selfWaiverInputBase();
  const summary = buildPreMergeReadinessSummary(
    { ...base, claimEvents },
    selfWaiverOptions({
      expectedClaimId: 'claim-456',
      expectedAgentId: 'github-copilot-cli-2',
    }),
  );
  assert.equal(claimIdentityInstalledAtOf(summary), '2026-05-11T22:00:00Z');
});

test('#2911 finding 6/round 15 (Copilot, decisive): touchesSelfReferentialAllowlist false suppresses the blocker even for an otherwise-stale, run-verified marker', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-no-allowlist-touch',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      touchesSelfReferentialAllowlist: false,
      autoWaiverRunVerified: { '4242': true },
    }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911 finding 6/round 15 (Copilot, decisive): an unverified run (forged or unresolvable citation) suppresses the blocker -- fail-open for staleness, the safe direction', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-unverified-run',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summaryFalse = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '4242': false } }),
  );
  assert.equal(staleSelfWaiverOf(summaryFalse).stale, false);

  const summaryAbsent = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({}),
  );
  assert.equal(staleSelfWaiverOf(summaryAbsent).stale, false);
});

test('#2911 (self-critique, mode/waivable gate): an otherwise-stale marker never blocks while ciGate.externalCheckWaivers.mode is not maintainer-authorized (the schema default)', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-mode-disabled',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      autoWaiverRunVerified: { '4242': true },
      externalCheckWaiverMode: 'disabled',
    }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911 (self-critique, mode/waivable gate): an otherwise-stale marker never blocks when the selector is not on the configured waivable-check surface', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-not-waivable',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      autoWaiverRunVerified: { '4242': true },
      waivableCheckSelectors: [{ selector: 'lint', matchMode: 'exact' }],
    }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
  assert.equal(selfWaiverBlockers(summary).length, 0);
});

test('#2911: an otherwise-stale marker blocks when mode is explicitly maintainer-authorized and the selector is configured waivable', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-mode-open',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      autoWaiverRunVerified: { '4242': true },
      externalCheckWaiverMode: 'maintainer-authorized',
      waivableCheckSelectors: [
        {
          selector: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
          matchMode: 'exact',
        },
      ],
    }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(selfWaiverBlockers(summary).length, 1);
});

test('#2911 claimless: an active-claim-bound wrongClaim marker fails closed to stale when no claim identity ever resolves (claimIdentityInstalledAt is empty)', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-claimless',
    claimId: 'some-claim',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, claimEvents: [], comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      claimless: true,
      autoWaiverRunVerified: { '4242': true },
    }),
  );
  assert.equal(claimIdentityInstalledAtOf(summary), '');
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'wrong-claim');
});

test('#3330: a none-bound auto-marker on an in-loop PR with no active claim is staleSelfWaiver reason wrong-claim', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-none-in-loop',
    claimId: 'none',
    expiresAt: '2026-05-13T00:00:00Z',
    runId: '4242',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, claimEvents: [], comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      claimless: true,
      autoWaiverRunVerified: { '4242': true },
    }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'wrong-claim');
  const claimlessSummary = buildPreMergeReadinessSummary(
    { ...base, claimEvents: [], comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      claimless: true,
      loopMembership: 'out-of-loop-claimless',
      autoWaiverRunVerified: { '4242': true },
    }),
  );
  assert.equal(staleSelfWaiverOf(claimlessSummary).stale, false);
});

test("#2911 (Codex review, PR #2915, P1): a fresher pass from a DIFFERENT producer never masks a stale pass from the checker workflow's own producer", () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  // A second, same-NAME `idd-advisory-convergence` check instance from a
  // distinct producer (a legacy status context, vs. the checker
  // workflow's own Actions check-run, which carries no `type`/
  // `workflowName` in this fixture's base shape) -- genuinely,
  // independently SUCCESS, completed LATER, with no waiver correlation
  // needed at all. Pre-fix, `selectLatestCheckInstance` picked a single
  // "latest" instance across BOTH producers flattened together, so this
  // fresher instance would have masked the checker's own stale pass
  // below entirely (`stale` would incorrectly read `false`).
  const checksWithDistinctProducer = [
    ...(base.checks ?? []),
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T23:50:00Z',
      type: 'status-context',
      workflowName: '',
    },
  ];
  const withDistinctProducer = { ...base, checks: checksWithDistinctProducer };
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired-multi-producer',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:30:00Z',
    runId: '4343',
    createdAt: '2026-05-11T23:10:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...withDistinctProducer,
      comments: [...(withDistinctProducer.comments ?? []), marker],
    },
    selfWaiverOptions({ autoWaiverRunVerified: { '4343': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'expired');
  assert.equal(selfWaiverBlockers(summary).length, 1);
});

test('#2911 (CodeRabbit + Copilot review, PR #2915, Major): a DIFFERENT-selector marker that reuses an already-verified run-id is never trusted as evidence for idd-advisory-convergence', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const foreignSelectorMarker = {
    id: 'self-waiver-foreign-selector',
    author: { login: 'github-actions[bot]' },
    body: renderExternalCheckWaiverComment({
      agentId: 'idd-advisory-convergence-self-waiver',
      claimId: 'claim-123',
      headSha: SELF_WAIVER_HEAD_SHA,
      checkSelector: 'some-other-check',
      reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
      expiresAt: '2026-05-11T23:30:00Z',
      runId: '5151',
    }),
    createdAt: '2026-05-11T23:10:00Z',
    updatedAt: '2026-05-11T23:10:00Z',
  };
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), foreignSelectorMarker] },
    // The run-id IS genuinely verified -- just for a marker that claims a
    // different check selector. Reusing that verification for
    // idd-advisory-convergence's own stale check would be the bug.
    selfWaiverOptions({ autoWaiverRunVerified: { '5151': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test('#2911 (Copilot review, PR #2915): a marker CREATED after the check already passed cannot retroactively justify that pass, even when its expiresAt is later', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    '2026-05-11T23:25:00Z',
  );
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-created-after-pass',
    claimId: 'claim-123',
    // expiresAt alone (naive upper-bound-only check) would satisfy the
    // old logic -- it's after the check's own completedAt (23:25).
    expiresAt: '2026-05-11T23:40:00Z',
    runId: '6161',
    // But this marker was CREATED after the check already passed, so it
    // could never have justified that earlier pass.
    createdAt: '2026-05-11T23:26:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '6161': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test('#2911 (Codex review, PR #2915, P1, fresh evidence against the producer-grouping fix itself): a legacy status-context producer sharing the name never causes a false positive via the null-completedAt fail-closed branch, even while the real checker workflow is genuinely fresh', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    // The REAL convergence workflow's own instance: fresh, no waiver
    // correlation needed at all -- no marker comment is added for it.
    'SUCCESS',
    '2026-05-11T23:55:00Z',
  );
  // An unrelated legacy status-context producer sharing the exact same
  // name, with NO completedAt (typical of a status context) -- pre-fix,
  // this producer's own candidacy hits the `passingCompletedAtMs ===
  // null` fail-closed branch, which unconditionally matches ANY
  // run-verified expired marker regardless of timing. This otherwise
  // unrelated marker (posted long ago, with no bearing on the REAL
  // workflow's fresh 23:55 pass) exists purely to give that branch
  // something to match.
  const checksWithStatusContextProducer = [
    ...(base.checks ?? []),
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: null,
      type: 'status-context',
      workflowName: '',
    },
  ];
  const withStatusContextProducer = {
    ...base,
    checks: checksWithStatusContextProducer,
  };
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-status-context-decoy',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T20:00:00Z',
    runId: '7171',
    createdAt: '2026-05-11T19:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...withStatusContextProducer,
      comments: [...(withStatusContextProducer.comments ?? []), marker],
    },
    selfWaiverOptions({ autoWaiverRunVerified: { '7171': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test('#2911 (Codex review, PR #2915, P1, fresh evidence against the type-only filter): an unrelated Actions workflow publishing a check-run under the identical name never causes a false positive, even while the real checker workflow is genuinely fresh', () => {
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    // The REAL convergence workflow's own instance: fresh, no marker
    // needed for it at all.
    'SUCCESS',
    '2026-05-11T23:55:00Z',
  );
  // A second, unrelated Actions workflow that happens to publish a
  // check-run under the exact same `idd-advisory-convergence` name --
  // type: 'check-run' alone (pre this fix) would let this producer
  // through, and its own older instance can independently trigger a
  // false `stale` regardless of the real checker's fresh state.
  const checksWithDecoyWorkflowProducer = [
    ...(base.checks ?? []),
    {
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      state: 'SUCCESS',
      completedAt: '2026-05-11T20:00:00Z',
      type: 'check-run',
      workflowName: 'Some Other Workflow',
    },
  ];
  const withDecoyWorkflowProducer = {
    ...base,
    checks: checksWithDecoyWorkflowProducer,
  };
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-decoy-workflow',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T21:00:00Z',
    runId: '8181',
    createdAt: '2026-05-11T19:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    {
      ...withDecoyWorkflowProducer,
      comments: [...(withDecoyWorkflowProducer.comments ?? []), marker],
    },
    selfWaiverOptions({ autoWaiverRunVerified: { '8181': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test('#2911 (Codex review, PR #2915, P2): a wrongClaim marker that already expired BEFORE the check completed cannot retroactively justify that pass, even though the claim identity later changed again', () => {
  // Same release -> re-claim shape as the claim-identity-transition-anchor
  // test above: claim-123 claimed 20:00, released 21:00, claim-456
  // claimed 22:00 -- so claimIdentityInstalledAt is 22:00, genuinely
  // AFTER the check's own pass below (this is the load-bearing setup
  // detail: without it, the wrongClaim branch never fires at all,
  // pre-fix or post-fix, and this test would prove nothing).
  const claimEvents = [
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        supersedes: 'none',
        timestamp: '2026-05-11T20:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T20:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderUnclaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        timestamp: '2026-05-11T21:00:00Z',
      }),
      createdAt: '2026-05-11T21:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli-2',
        claimId: 'claim-456',
        supersedes: 'none',
        timestamp: '2026-05-11T22:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T22:00:00Z',
      author: { login: 'kurone-kito' },
    },
  ];
  const base = withSelfWaiverCheckState(
    selfWaiverInputBase(),
    'SUCCESS',
    // The check's own genuine pass -- AFTER the marker below already
    // expired (19:30), but BEFORE claim-456 is installed (22:00).
    '2026-05-11T20:30:00Z',
  );
  // Posted under claim-123 (the OLD claim), and already expired by
  // 19:30 -- well before the 20:30 pass this test's marker must never
  // be blamed for.
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-wrongclaim-already-expired',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T19:30:00Z',
    runId: '9191',
    createdAt: '2026-05-11T19:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, claimEvents, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      expectedClaimId: 'claim-456',
      expectedAgentId: 'github-copilot-cli-2',
      autoWaiverRunVerified: { '9191': true },
    }),
  );
  // Sanity-check the load-bearing setup detail before asserting on the
  // fix itself: claimIdentityInstalledAt genuinely postdates the pass.
  assert.equal(claimIdentityInstalledAtOf(summary), '2026-05-11T22:00:00Z');
  assert.equal(staleSelfWaiverOf(summary).stale, false);
});

test("#2911 (Codex review, PR #2915, P1): a claim handoff landing between the run's startedAt and completedAt still counts as wrong-claim-stale, even though completedAt alone reads after the handoff", () => {
  // The run STARTS (and fetches its comment/waiver evidence) while
  // claim-123 is still active, but doesn't COMPLETE until after
  // claim-456 is installed -- the exact race this finding is about.
  const claimEvents = [
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        supersedes: 'none',
        timestamp: '2026-05-11T20:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T20:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderUnclaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        timestamp: '2026-05-11T21:00:00Z',
      }),
      createdAt: '2026-05-11T21:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli-2',
        claimId: 'claim-456',
        supersedes: 'none',
        timestamp: '2026-05-11T22:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T22:00:00Z',
      author: { login: 'kurone-kito' },
    },
  ];
  const fixture = selfWaiverInputBase();
  const checks = (fixture.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? {
          ...check,
          state: 'SUCCESS',
          // Started BEFORE the 22:00 handoff, completed AFTER it --
          // `completedAt` alone would read as "fresh" (>= 22:00), but
          // the run's own evidence-fetch happened under claim-123.
          startedAt: '2026-05-11T21:30:00Z',
          completedAt: '2026-05-11T22:30:00Z',
        }
      : check,
  );
  const base = { ...fixture, checks };
  // Covers the 22:30 pass within its own window, so the createdAt/
  // expiresAt bounds (unaffected by this fix) don't exclude it.
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-started-before-handoff',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:00:00Z',
    runId: '5252',
    createdAt: '2026-05-11T21:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, claimEvents, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      expectedClaimId: 'claim-456',
      expectedAgentId: 'github-copilot-cli-2',
      autoWaiverRunVerified: { '5252': true },
    }),
  );
  assert.equal(claimIdentityInstalledAtOf(summary), '2026-05-11T22:00:00Z');
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'wrong-claim');
});

test('#2911 (Codex review, PR #2915, round 7, P1): a run started at the EXACT same instant a claim handoff installed is still wrong-claim-stale -- a tie is no evidence the run started after the handoff', () => {
  const claimEvents = [
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        supersedes: 'none',
        timestamp: '2026-05-11T20:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T20:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderUnclaimedByMarker({
        agentId: 'github-copilot-cli',
        claimId: 'claim-123',
        timestamp: '2026-05-11T21:00:00Z',
      }),
      createdAt: '2026-05-11T21:00:00Z',
      author: { login: 'kurone-kito' },
    },
    {
      body: renderClaimedByMarker({
        agentId: 'github-copilot-cli-2',
        claimId: 'claim-456',
        supersedes: 'none',
        timestamp: '2026-05-11T22:00:00Z',
        branch: 'issue/309-pre-merge-readiness',
      }),
      createdAt: '2026-05-11T22:00:00Z',
      author: { login: 'kurone-kito' },
    },
  ];
  const fixture = selfWaiverInputBase();
  const checks = (fixture.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? {
          ...check,
          state: 'SUCCESS',
          // startedAt serializes to the EXACT same instant claim-456
          // installs -- there is no positive evidence the run's own
          // evidence-fetch happened after the handoff rather than
          // immediately before it in the same timestamp interval.
          startedAt: '2026-05-11T22:00:00Z',
          completedAt: '2026-05-11T22:30:00Z',
        }
      : check,
  );
  const base = { ...fixture, checks };
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-tied-handoff',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T23:00:00Z',
    runId: '5253',
    createdAt: '2026-05-11T21:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, claimEvents, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({
      expectedClaimId: 'claim-456',
      expectedAgentId: 'github-copilot-cli-2',
      autoWaiverRunVerified: { '5253': true },
    }),
  );
  assert.equal(claimIdentityInstalledAtOf(summary), '2026-05-11T22:00:00Z');
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'wrong-claim');
});

test("#2911 (Codex review, PR #2915, round 7, P2): a marker that expires mid-run, before the run's slower completedAt but after its own startedAt, still counts as having covered the pass it correlates to", () => {
  const base = selfWaiverInputBase();
  const checks = (base.checks ?? []).map((check) =>
    check.name === DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR
      ? {
          ...check,
          state: 'SUCCESS',
          // The run's own evidence-fetch happens near startedAt
          // (21:00), while the marker below is still valid -- it only
          // expires (21:30) before the run's slower completedAt
          // (22:00). Anchoring the upper bound on completedAt alone
          // would wrongly treat this as "expired before the pass" and
          // suppress the blocker entirely.
          startedAt: '2026-05-11T21:00:00Z',
          completedAt: '2026-05-11T22:00:00Z',
        }
      : check,
  );
  // Same claim throughout (matches the fixture's default
  // expectedClaimId/activeClaimId) so this marker is classified purely
  // by expiry (the `expired` bucket), never `wrongClaim`.
  const marker = selfWaiverMarkerComment({
    id: 'self-waiver-expired-mid-run',
    claimId: 'claim-123',
    expiresAt: '2026-05-11T21:30:00Z',
    runId: '5254',
    createdAt: '2026-05-11T20:00:00Z',
  });
  const summary = buildPreMergeReadinessSummary(
    { ...base, checks, comments: [...(base.comments ?? []), marker] },
    selfWaiverOptions({ autoWaiverRunVerified: { '5254': true } }),
  );
  assert.equal(staleSelfWaiverOf(summary).stale, true);
  assert.equal(staleSelfWaiverOf(summary).reason, 'expired');
});

// ---------------------------------------------------------------------------
// #3624: deferred-follow-up merge gates. A review finding deferred under
// `critiqueLoop.deferAfterRounds` / `critiqueLoop.deferByUrgency` is filed as
// one follow-up issue (defer-source marker + one `Refs` line naming the
// origin issue) and its source thread gets a "deferred to follow-up issue #N"
// reply. Nothing reconciled the two halves when a session stopped between
// them, so the pre-merge check now reports every open marked follow-up the
// pull request never names.
// ---------------------------------------------------------------------------

const DEFER_TEST_MARKER =
  '<!-- idd-skill-authoring-defer-source: review-fix-loop-cutoff -->';
const DEFER_NEEDS_DECISION_TEST_MARKER =
  '<!-- idd-skill-authoring-defer-source: review-needs-decision -->';

function followUpBody(
  refsLine: string | null,
  options: { marker?: string | null } = {},
): string {
  const marker =
    options.marker === undefined ? DEFER_TEST_MARKER : options.marker;
  return [
    '<!-- idd-skill-authoring-publication: target=t; anchor=t; set=s; session=x; token=k -->',
    marker,
    '',
    refsLine,
    '',
    '## Background',
    '',
    'A deferred review finding.',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

function deferHit(
  number: number,
  overrides: {
    body?: string;
    state?: unknown;
    labels?: unknown;
  } = {},
) {
  return {
    number,
    state: overrides.state === undefined ? 'open' : overrides.state,
    labels:
      overrides.labels === undefined
        ? [{ name: 'status:authoring' }]
        : overrides.labels,
    body: overrides.body ?? followUpBody('Refs #7'),
  };
}

function deferEvidence(input: {
  hits?: unknown[];
  error?: string;
  origins?: number[];
  mentionTexts?: string[];
  prefix?: string;
  label?: string;
}) {
  const fixture: FakeProviderFixture = {
    searchResults: input.hits ?? [],
    ...(input.error === undefined
      ? {}
      : { searchOpenWorkItemsError: input.error }),
  };
  const port = createFakeProviderAdapter(fixture);
  const evidence = computeDeferFollowUps({
    port,
    owner: 'o',
    repo: 'r',
    markerPrefix: input.prefix ?? 'idd-skill',
    authoringLabelName: input.label ?? 'status:authoring',
    originIssueNumbers: input.origins ?? [7],
    mentionTexts: input.mentionTexts ?? [],
  });
  return { evidence, readCalls: fixture.readCalls ?? [] };
}

test('mentionsIssue: a bare #N, a code-span #N, a same-repository qualified reference, and a same-repository issue URL all name the issue', () => {
  for (const text of [
    'deferred to #3615',
    'Refs #3615.',
    '(#3615)',
    'see `#3615` for the follow-up',
    'o/r#3615',
    'O/R#3615',
    'https://github.com/o/r/issues/3615',
    'https://ghe.example.com/o/r/issues/3615#issuecomment-99',
    'https://GITHUB.com/O/R/issues/3615',
    '#3615/3616',
    '#3615;',
    '#3615,',
    '[#3615]',
    'AT&T #3615',
  ]) {
    assert.equal(mentionsIssue(text, 3615, 'o', 'r'), true, text);
  }
});

test('mentionsIssue: a longer number, another repository, or an unrelated token never names the issue', () => {
  for (const text of [
    '#36150',
    '#361',
    'other/repo#3615',
    'o/r2#3615',
    'x#3615',
    'issue-#3615',
    'https://github.com/other/repo/issues/3615',
    'https://github.com/o/r2/issues/3615',
    'https://github.com/o/r/issues/36150',
    'https://github.com/o/r/pull/3615',
    '',
  ]) {
    assert.equal(mentionsIssue(text, 3615, 'o', 'r'), false, text);
  }
});

// #3633: prose that merely resembles an issue reference is not one on GitHub,
// so it must not clear the gate: a trailing word character, an HTML character
// reference, and the same lookalikes for the qualified and URL forms.
test('mentionsIssue: a trailing word character or an HTML entity before the # is a lookalike, not a mention', () => {
  for (const text of [
    '#3615abc',
    '#3615_',
    '&#3615;',
    '&amp;#3615;',
    '&nbsp;#3615',
    'o/r#3615abc',
    'https://github.com/o/r/issues/3615abc',
  ]) {
    assert.equal(mentionsIssue(text, 3615, 'o', 'r'), false, text);
  }
});

test('resolveDeferMarkerPrefix: the trusted config markerPrefix, defaulting to idd-skill for an absent, blank, or non-string value', () => {
  assert.equal(resolveDeferMarkerPrefix({ markerPrefix: ' acme ' }), 'acme');
  for (const config of [null, undefined, {}, { markerPrefix: '  ' }]) {
    assert.equal(resolveDeferMarkerPrefix(config), 'idd-skill');
  }
  assert.equal(resolveDeferMarkerPrefix({ markerPrefix: 42 }), 'idd-skill');
});

test('computeDeferFollowUps: no origin issue is a verified empty result and performs no search', () => {
  const { evidence, readCalls } = deferEvidence({
    origins: [],
    hits: [deferHit(12)],
  });
  assert.deepEqual(evidence, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
  assert.deepEqual(readCalls, []);
});

test('computeDeferFollowUps: exactly one strict search bounded by the shared result cap, carrying the marker prefix', () => {
  const { evidence, readCalls } = deferEvidence({
    origins: [7, 8],
    hits: [deferHit(12)],
    prefix: 'idd-skill',
  });
  assert.equal(readCalls.length, 1);
  assert.deepEqual(readCalls[0], {
    method: 'searchOpenWorkItems',
    args: [
      {
        matchBody: 'idd-skill-authoring-defer-source',
        fields: ['number', 'body', 'labels', 'state'],
        limit: GH_SEARCH_RESULT_CAP,
        strict: true,
      },
    ],
  });
  assert.deepEqual(evidence.items, [
    { number: 12, heldByAuthoringLabel: true, origin: 7, reconciled: false },
  ]);
});

test('computeDeferFollowUps: an open marked follow-up is reconciled only when a text names it', () => {
  const unreconciled = deferEvidence({
    hits: [deferHit(12)],
    mentionTexts: ['Closes #7', 'unrelated #120 and #1'],
  });
  assert.equal(unreconciled.evidence.items[0].reconciled, false);
  const reconciled = deferEvidence({
    hits: [deferHit(12)],
    mentionTexts: ['nothing', 'deferred to follow-up issue #12'],
  });
  assert.equal(reconciled.evidence.items[0].reconciled, true);
});

test('computeDeferFollowUps: review-needs-decision follows the PR-body and conversation reconciliation paths but not a PR-number origin (#3778)', () => {
  const bodyReconciled = deferEvidence({
    hits: [
      deferHit(70, {
        body: followUpBody('Refs #7', {
          marker: DEFER_NEEDS_DECISION_TEST_MARKER,
        }),
      }),
    ],
    mentionTexts: ['PR body: follow-up issue #70'],
  });
  assert.deepEqual(bodyReconciled.evidence.items, [
    { number: 70, heldByAuthoringLabel: true, origin: 7, reconciled: true },
  ]);

  const commentReconciled = deferEvidence({
    hits: [
      deferHit(71, {
        body: followUpBody('Refs #7', {
          marker: DEFER_NEEDS_DECISION_TEST_MARKER,
        }),
      }),
    ],
    mentionTexts: ['conversation comment: follow-up issue #71'],
  });
  assert.equal(commentReconciled.evidence.items[0].reconciled, true);

  const pullRequestOrigin = deferEvidence({
    origins: [7],
    hits: [
      deferHit(72, {
        body: followUpBody('Refs #700', {
          marker: DEFER_NEEDS_DECISION_TEST_MARKER,
        }),
      }),
    ],
  });
  assert.deepEqual(pullRequestOrigin.evidence.items, []);

  const unknownValue = deferEvidence({
    hits: [
      deferHit(73, {
        body: followUpBody('Refs #7', {
          marker: '<!-- idd-skill-authoring-defer-source: future-value -->',
        }),
      }),
    ],
  });
  assert.deepEqual(unknownValue.evidence.items, []);
});

test('computeDeferFollowUps: a follow-up is never attributed when it lacks the marker, keeps it only in a code region, or has a missing or ambiguous or unrelated Refs line', () => {
  const excluded = [
    deferHit(20, { body: followUpBody('Refs #7', { marker: null }) }),
    deferHit(21, {
      body: followUpBody('Refs #7', {
        marker: `\`${DEFER_TEST_MARKER}\``,
      }),
    }),
    deferHit(22, {
      body: followUpBody('Refs #7', {
        marker: `\`\`\`\n${DEFER_TEST_MARKER}\n\`\`\``,
      }),
    }),
    deferHit(23, { body: followUpBody('Refs #99') }),
    deferHit(24, { body: followUpBody(null) }),
    deferHit(25, { body: followUpBody('Refs #7\nRefs #8') }),
    deferHit(26, { body: followUpBody('Refs #7, #8') }),
    deferHit(27, {
      body: followUpBody('Refs #7 (background; originating issue #8)'),
    }),
  ];
  const { evidence } = deferEvidence({ hits: excluded, origins: [7] });
  assert.deepEqual(evidence, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
});

test('computeDeferFollowUps: only an open follow-up counts, matching the state case-insensitively', () => {
  const { evidence } = deferEvidence({
    hits: [
      deferHit(30, { state: 'closed' }),
      deferHit(31, { state: 'CLOSED' }),
      deferHit(34, { state: 'open' }),
      deferHit(35, { state: 'OPEN' }),
    ],
  });
  assert.deepEqual(
    evidence.items.map((item) => item.number),
    [34, 35],
  );
});

// A result entry the search returned without a usable identity or state cannot
// be told from a real follow-up, so silently skipping it would let a marked
// follow-up drop out and the check read as a verified empty result.
for (const [label, entry] of [
  ['a string entry', 'oops'],
  ['a null entry', null],
  ['an array entry', []],
  ['an entry with no number', { ...deferHit(30), number: undefined }],
  ['an entry with a string number', { ...deferHit(30), number: '30' }],
  ['an entry with a zero number', deferHit(0)],
  ['an entry with a fractional number', deferHit(30.5)],
  ['an entry with a null state', deferHit(30, { state: null })],
  ['an entry with a numeric state', deferHit(30, { state: 5 })],
  ['an entry with no state', { ...deferHit(30), state: undefined }],
  ['an entry with an object body', { ...deferHit(30), body: {} }],
] as [string, unknown][]) {
  test(`computeDeferFollowUps: ${label} fails the whole check closed, even beside a valid follow-up`, () => {
    const { evidence } = deferEvidence({ hits: [deferHit(12), entry] });
    assert.equal(evidence.checked, false);
    assert.match(
      evidence.unverifiedReason ?? '',
      /without a usable number, state, or body/,
    );
    assert.deepEqual(evidence.items, []);
  });
}

test('computeDeferFollowUps: an entry with a null or absent body is skipped, not malformed', () => {
  const { evidence } = deferEvidence({
    hits: [
      deferHit(12),
      { ...deferHit(30), body: null },
      { ...deferHit(31), body: undefined },
    ],
  });
  assert.equal(evidence.checked, true);
  assert.deepEqual(
    evidence.items.map((item) => item.number),
    [12],
  );
});

test('computeDeferFollowUps: a Refs line naming any origin issue attributes it, and each item records its own origin', () => {
  const { evidence } = deferEvidence({
    origins: [7, 8],
    hits: [
      deferHit(40, { body: followUpBody('Refs #8') }),
      deferHit(41, { body: followUpBody('Refs #7') }),
    ],
  });
  assert.deepEqual(
    evidence.items.map((item) => [item.number, item.origin]),
    [
      [40, 8],
      [41, 7],
    ],
  );
});

test('computeDeferFollowUps: heldByAuthoringLabel reads object or string labels, case-insensitively, and is false without the configured label', () => {
  const held = (labels: unknown, label = 'status:authoring') =>
    deferEvidence({ hits: [deferHit(50, { labels })], label }).evidence.items[0]
      .heldByAuthoringLabel;
  assert.equal(held([{ name: 'Status:Authoring' }]), true);
  assert.equal(held(['status:authoring']), true);
  assert.equal(held([{ name: 'enhancement' }]), false);
  assert.equal(held([]), false);
  assert.equal(held('not-an-array'), false);
  assert.equal(held([{ name: 'hold' }], 'hold'), true);
});

test('computeDeferFollowUps: items are sorted by issue number and a repeated hit is counted once', () => {
  const { evidence } = deferEvidence({
    hits: [deferHit(9), deferHit(3), deferHit(9), deferHit(6)],
  });
  assert.deepEqual(
    evidence.items.map((item) => item.number),
    [3, 6, 9],
  );
});

test('computeDeferFollowUps: a custom marker prefix recognizes only its own marker', () => {
  const acme = '<!-- acme-authoring-defer-source: review-fix-loop-cutoff -->';
  const { evidence, readCalls } = deferEvidence({
    prefix: 'acme',
    hits: [
      deferHit(60, { body: followUpBody('Refs #7', { marker: acme }) }),
      deferHit(61),
    ],
  });
  assert.deepEqual(
    evidence.items.map((item) => item.number),
    [60],
  );
  assert.equal(
    (readCalls[0].args[0] as { matchBody: string }).matchBody,
    'acme-authoring-defer-source',
  );
});

test('computeDeferFollowUps: a search that throws is unverified with its cause, never an empty successful result', () => {
  const { evidence } = deferEvidence({
    error: 'gh: API rate limit exceeded\nsecond line',
    hits: [deferHit(12)],
  });
  assert.equal(evidence.checked, false);
  assert.match(evidence.unverifiedReason ?? '', /rate limit exceeded/);
  assert.doesNotMatch(evidence.unverifiedReason ?? '', /second line/);
  assert.deepEqual(evidence.items, []);
});

test('computeDeferFollowUps: a non-array result is unverified', () => {
  const port = createFakeProviderAdapter({});
  const evidence = computeDeferFollowUps({
    port: {
      ...port,
      searchOpenWorkItems: () => ({ message: 'rate limited' }) as never,
    },
    owner: 'o',
    repo: 'r',
    markerPrefix: 'idd-skill',
    authoringLabelName: 'status:authoring',
    originIssueNumbers: [7],
    mentionTexts: [],
  });
  assert.equal(evidence.checked, false);
  assert.match(evidence.unverifiedReason ?? '', /non-array/);
});

test('computeDeferFollowUps: a result at the search cap is unverified, one below it is verified', () => {
  const filler = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      number: 1000 + index,
      state: 'open',
      labels: [],
      body: '',
    }));
  const atCap = deferEvidence({ hits: filler(GH_SEARCH_RESULT_CAP) });
  assert.equal(atCap.evidence.checked, false);
  assert.match(atCap.evidence.unverifiedReason ?? '', /cap/);
  const belowCap = deferEvidence({ hits: filler(GH_SEARCH_RESULT_CAP - 1) });
  assert.equal(belowCap.evidence.checked, true);
});

/** The smallest report `computePreMergeReadinessBlockers` needs to evaluate
 * the deferred-follow-up gates alone; callers filter by gate name. */
function deferBlockers(deferFollowUps: unknown) {
  const report: Record<string, unknown> =
    deferFollowUps === undefined ? {} : { deferFollowUps };
  return computePreMergeReadinessBlockers(report).filter((blocker) =>
    blocker.gate.startsWith('deferred-followup-'),
  );
}

test('deferFollowUps blockers: an absent section adds no blocker, so every earlier report and fixture stays valid', () => {
  assert.deepEqual(deferBlockers(undefined), []);
});

test('deferFollowUps blockers: a verified section with no items, or only reconciled items, adds no blocker', () => {
  assert.deepEqual(
    deferBlockers({ checked: true, unverifiedReason: null, items: [] }),
    [],
  );
  assert.deepEqual(
    deferBlockers({
      checked: true,
      unverifiedReason: null,
      items: [
        {
          number: 12,
          heldByAuthoringLabel: true,
          origin: 7,
          reconciled: true,
        },
      ],
    }),
    [],
  );
});

test('deferFollowUps blockers: one deferred-followup-unreconciled blocker per unreconciled item, in item order, naming the follow-up and both repairs', () => {
  const blockers = deferBlockers({
    checked: true,
    unverifiedReason: null,
    items: [
      { number: 12, heldByAuthoringLabel: true, origin: 7, reconciled: false },
      { number: 13, heldByAuthoringLabel: false, origin: 7, reconciled: true },
      { number: 14, heldByAuthoringLabel: false, origin: 8, reconciled: false },
    ],
  });
  assert.deepEqual(
    blockers.map((blocker) => blocker.gate),
    ['deferred-followup-unreconciled', 'deferred-followup-unreconciled'],
  );
  const [first, second] = blockers;
  assert.match(first.detail, /#12/);
  assert.match(first.detail, /deferred from #7/);
  assert.match(first.detail, /still under its authoring hold/);
  assert.match(
    first.detail,
    /\*\*Rejected\*\* — deferred to follow-up issue #12/,
  );
  assert.match(first.detail, /post a pull request comment naming #12/);
  assert.match(first.detail, /issueAuthoring\.authoringStaleAge/);
  assert.match(first.detail, /return to E1/);
  assert.match(second.detail, /#14/);
  assert.match(second.detail, /deferred from #8/);
  assert.doesNotMatch(second.detail, /still under its authoring hold/);
});

test('deferFollowUps blockers: an unverified section adds only deferred-followup-unverified, carrying the cause', () => {
  const blockers = deferBlockers({
    checked: false,
    unverifiedReason: 'the follow-up search failed: rate limit',
    items: [
      { number: 12, heldByAuthoringLabel: false, origin: 7, reconciled: false },
    ],
  });
  assert.deepEqual(
    blockers.map((blocker) => blocker.gate),
    ['deferred-followup-unverified'],
  );
  assert.match(blockers[0].detail, /rate limit/);
  assert.match(blockers[0].detail, /never reads as zero follow-ups/);
});

for (const malformed of [
  null,
  'checked',
  [],
  {},
  { checked: 'yes', items: [] },
  { checked: true, items: 'none' },
  { checked: true, unverifiedReason: null },
  { checked: true, items: [] },
  { checked: true, unverifiedReason: undefined, items: [] },
]) {
  test(`deferFollowUps blockers: malformed evidence ${JSON.stringify(malformed)} fails closed to unverified, never to zero follow-ups`, () => {
    const blockers = deferBlockers(malformed);
    assert.deepEqual(
      blockers.map((blocker) => blocker.gate),
      ['deferred-followup-unverified'],
    );
    assert.match(blockers[0].detail, /missing or malformed/);
  });
}

test('buildPreMergeReadinessSummary: an absent deferFollowUps option leaves the key out, and an explicit null is embedded and fails closed to unverified', () => {
  const summaryFor = (options: Record<string, unknown>) =>
    buildPreMergeReadinessSummary(
      { prHeadSha: 'a'.repeat(40), comments: [] },
      { now: '2026-08-02T00:05:00Z', ...options },
    );
  const absent = summaryFor({});
  assert.equal('deferFollowUps' in absent, false);
  assert.ok(
    !(absent.blockers as { gate: string }[]).some((blocker) =>
      blocker.gate.startsWith('deferred-followup-'),
    ),
  );
  const nulled = summaryFor({ deferFollowUps: null });
  assert.equal('deferFollowUps' in nulled, true);
  assert.deepEqual(
    (nulled.blockers as { gate: string }[])
      .map((blocker) => blocker.gate)
      .filter((gate) => gate.startsWith('deferred-followup-')),
    ['deferred-followup-unverified'],
  );
});

// #3633: the section's own shape was already validated, but each item's
// `reconciled` was honored without checking the item, so `{ reconciled: true }`
// passed and an empty item blocked as follow-up `#?`.
const WELL_FORMED_ITEM = {
  number: 12,
  heldByAuthoringLabel: false,
  origin: 7,
  reconciled: false,
};
for (const [label, item] of [
  ['only reconciled', { reconciled: true }],
  ['empty', {}],
  ['null', null],
  ['a string', 'item'],
  ['an array', []],
  ['a string number', { ...WELL_FORMED_ITEM, number: '12' }],
  ['a zero number', { ...WELL_FORMED_ITEM, number: 0 }],
  ['a negative number', { ...WELL_FORMED_ITEM, number: -12 }],
  ['a zero origin', { ...WELL_FORMED_ITEM, origin: 0 }],
  ['a fractional origin', { ...WELL_FORMED_ITEM, origin: 7.5 }],
  ['a string origin', { ...WELL_FORMED_ITEM, origin: '7' }],
  ['a non-boolean reconciled', { ...WELL_FORMED_ITEM, reconciled: 'true' }],
  ['a missing reconciled', { ...WELL_FORMED_ITEM, reconciled: undefined }],
  [
    'a non-boolean heldByAuthoringLabel',
    { ...WELL_FORMED_ITEM, heldByAuthoringLabel: 1 },
  ],
] as [string, unknown][]) {
  test(`deferFollowUps blockers: an item that is ${label} makes the whole section unverified, never a per-item blocker or a pass`, () => {
    const blockers = deferBlockers({
      checked: true,
      unverifiedReason: null,
      items: [{ ...WELL_FORMED_ITEM, reconciled: true }, item],
    });
    assert.deepEqual(
      blockers.map((blocker) => blocker.gate),
      ['deferred-followup-unverified'],
    );
    assert.match(blockers[0].detail, /evidence items\[1\] is malformed/);
  });
  // The item alone, at index 0: the spec's literal scenario, and the one a
  // `> 0` off-by-one in the position check would let through.
  test(`deferFollowUps blockers: a sole item that is ${label} is unverified evidence, never a pass`, () => {
    const blockers = deferBlockers({
      checked: true,
      unverifiedReason: null,
      items: [item],
    });
    assert.deepEqual(
      blockers.map((blocker) => blocker.gate),
      ['deferred-followup-unverified'],
    );
    assert.match(blockers[0].detail, /evidence items\[0\] is malformed/);
  });
}

test('deferFollowUps blockers: a malformed item never masks the real cause of unverified evidence', () => {
  const [blocker] = deferBlockers({
    checked: false,
    unverifiedReason: null,
    items: [{}],
  });
  assert.equal(blocker.gate, 'deferred-followup-unverified');
  assert.match(blocker.detail, /missing or malformed/);
  assert.doesNotMatch(blocker.detail, /items\[0\]/);
});

test('deferFollowUps blockers: well-formed items keep their behavior for both reconciled values, and the position names the first malformed item', () => {
  assert.deepEqual(
    deferBlockers({
      checked: true,
      unverifiedReason: null,
      items: [
        { ...WELL_FORMED_ITEM, reconciled: true },
        { ...WELL_FORMED_ITEM, number: 13, reconciled: false },
      ],
    }).map((blocker) => blocker.gate),
    ['deferred-followup-unreconciled'],
  );
  const [blocker] = deferBlockers({
    checked: true,
    unverifiedReason: null,
    items: [WELL_FORMED_ITEM, WELL_FORMED_ITEM, {}, null],
  });
  assert.equal(blocker.gate, 'deferred-followup-unverified');
  assert.match(blocker.detail, /evidence items\[2\] is malformed/);
});

test('deferFollowUps blockers: a verified section that still carries an unverifiedReason is inconsistent evidence and fails closed, naming that reason', () => {
  const blockers = deferBlockers({
    checked: true,
    unverifiedReason: 'the follow-up search failed: rate limit',
    items: [],
  });
  assert.deepEqual(
    blockers.map((blocker) => blocker.gate),
    ['deferred-followup-unverified'],
  );
  assert.match(blockers[0].detail, /rate limit/);
});

test('deferFollowUps blockers: only repair (b) closes the follow-up; repair (a) keeps it open and needs no authoring ownership', () => {
  const [blocker] = deferBlockers({
    checked: true,
    unverifiedReason: null,
    items: [
      { number: 12, heldByAuthoringLabel: true, origin: 7, reconciled: false },
    ],
  });
  const repairA = blocker.detail.indexOf('(a) ');
  const repairB = blocker.detail.indexOf('(b) ');
  const close = blocker.detail.indexOf('close #12 as not planned');
  assert.ok(repairA >= 0 && repairB > repairA, blocker.detail);
  assert.ok(close > repairB, 'the close step belongs to repair (b) only');
  const repairAText = blocker.detail.slice(repairA, repairB);
  assert.match(repairAText, /needs no authoring ownership/);
  assert.match(repairAText, /leaves #12 open/);
  assert.doesNotMatch(repairAText, /not planned/);
});

test('deferFollowUps blockers: a ready report gains exactly one blocker from an unreconciled follow-up and none once it is reconciled', () => {
  const ready = {
    prHeadSha: 'a'.repeat(40),
    reviewCurrency: { comparisonRoute: 'proceed', comparisonReason: 'match' },
    threads: { actionableCount: 0 },
    advisoryWait: { f3Outcome: 'SATISFIED' },
    ci: {
      status: 'success',
      requiredChecksPassing: true,
      noRequiredChecksConfigured: false,
      presentRunConclusion: 'all-passing',
      discardedNonPassingRequiredChecks: [],
    },
    reviewerStates: {
      requiredApprovalsSatisfied: true,
      codeownerApprovalSatisfied: true,
      codeownerSelfApproval: { status: 'not_applicable' },
    },
    claim: { matchesExpectedClaim: true, reason: 'match' },
    dispositionEvidence: { route: 'proceed', blockingCount: 0 },
    branchCurrency: {
      mergeStateStatus: 'CLEAN',
      mergeable: 'MERGEABLE',
      requiresUpToDateHead: false,
      requiresUpToDateHeadSource: 'none',
    },
  };
  assert.deepEqual(computePreMergeReadinessBlockers(ready), []);
  const item = {
    number: 12,
    heldByAuthoringLabel: false,
    origin: 7,
    reconciled: false,
  };
  const blocked = computePreMergeReadinessBlockers({
    ...ready,
    deferFollowUps: { checked: true, unverifiedReason: null, items: [item] },
  });
  assert.deepEqual(
    blocked.map((blocker) => blocker.gate),
    ['deferred-followup-unreconciled'],
  );
  assert.deepEqual(
    computePreMergeReadinessBlockers({
      ...ready,
      deferFollowUps: {
        checked: true,
        unverifiedReason: null,
        items: [{ ...item, reconciled: true }],
      },
    }),
    [],
  );
});

// --- #3624: the collector wires the follow-up evidence end to end -----------

/** A non-claimless fake-provider fixture (claim issue 7, PR 1) with room for
 * every text the deferred-follow-up check reads. */
function deferCollectorFixture(
  overrides: {
    body?: string;
    comments?: string[];
    reviewBodies?: string[];
    threads?: { resolved: boolean; body: string }[];
    searchResults?: unknown[];
    searchOpenWorkItemsError?: string;
    closingIssuesReferences?: unknown[];
  } = {},
) {
  const fixture: FakeProviderFixture = {
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: overrides.closingIssuesReferences ?? [
          { number: 7 },
        ],
        body: overrides.body ?? 'Closes #7',
      },
    },
    comments: {
      1: (overrides.comments ?? []).map((body, index) => ({
        id: 900 + index,
        body,
        createdAt: '2026-08-01T00:00:00Z',
        updatedAt: '2026-08-01T00:00:00Z',
        authorLogin: 'commenter',
      })),
    },
    reviews: {
      1: (overrides.reviewBodies ?? []).map((body, index) => ({
        id: 800 + index,
        state: 'COMMENTED',
        user: { login: 'reviewer-user' },
        submitted_at: '2026-08-01T00:00:00Z',
        commit_id: 'a'.repeat(40),
        body,
      })),
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: {
      1: (overrides.threads ?? []).map((thread, index) => ({
        id: `RT_${index}`,
        isResolved: thread.resolved,
        comments: [
          {
            body: thread.body,
            createdAt: '2026-08-01T00:00:00Z',
            updatedAt: '2026-08-01T00:00:00Z',
            authorLogin: 'reviewer-user',
            pullRequestReviewId: null,
          },
        ],
      })),
    },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-08-01T00:00:00Z' },
    },
    repositoryDefaultBranch: 'main',
    searchResults: overrides.searchResults ?? [deferHit(12)],
    ...(overrides.searchOpenWorkItemsError === undefined
      ? {}
      : { searchOpenWorkItemsError: overrides.searchOpenWorkItemsError }),
  };
  return { fixture, port: createFakeProviderAdapter(fixture) };
}

function collectDeferReport(
  port: ProviderPort,
  args: string[] = ['--claim-issue', '7'],
  config: unknown = {},
) {
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      ...args,
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-02T00:00:00Z',
    ],
    () => port,
    () => config as never,
  );
  return {
    report,
    evidence: report.deferFollowUps as {
      checked: boolean;
      unverifiedReason: string | null;
      items: { number: number; reconciled: boolean; origin: number }[];
    },
    gates: (report.blockers as { gate: string; detail: string }[]).map(
      (blocker) => blocker.gate,
    ),
  };
}

test('collectPreMergeReadiness: an open marked follow-up the PR never names blocks with deferred-followup-unreconciled, from one search and one snapshot read', () => {
  const { fixture, port } = deferCollectorFixture();
  const { report, evidence, gates } = collectDeferReport(port);
  assert.equal(evidence.checked, true);
  assert.deepEqual(
    evidence.items.map((item) => [item.number, item.reconciled, item.origin]),
    [[12, false, 7]],
  );
  assert.ok(gates.includes('deferred-followup-unreconciled'), gates.join());
  assert.ok(!gates.includes('deferred-followup-unverified'));
  const blocker = (report.blockers as { gate: string; detail: string }[]).find(
    (entry) => entry.gate === 'deferred-followup-unreconciled',
  );
  assert.match(blocker?.detail ?? '', /#12/);
  assert.match(blocker?.detail ?? '', /authoringStaleAge/);
  assert.equal(report.ready, false);
  // Exactly one enumeration read, and the PR body arrives on the one existing
  // readiness snapshot read rather than a request of its own.
  const calls = fixture.readCalls ?? [];
  assert.equal(
    calls.filter((call) => call.method === 'searchOpenWorkItems').length,
    1,
  );
  assert.equal(
    calls.filter((call) => call.method === 'getChangeRequestReadinessSnapshot')
      .length,
    1,
  );
  assert.equal(calls.length, 2);
});

const RECONCILING_SOURCES: [
  string,
  Parameters<typeof deferCollectorFixture>[0],
][] = [
  ['the PR body', { body: 'Closes #7\n\nDeferred a finding to #12.' }],
  ['a conversation comment', { comments: ['deferred to follow-up #12'] }],
  ['a review body', { reviewBodies: ['see the follow-up in o/r#12'] }],
  [
    'an unresolved review-thread comment',
    {
      threads: [{ resolved: false, body: '**Rejected** — deferred to #12' }],
    },
  ],
  [
    'a resolved review-thread comment',
    {
      threads: [
        {
          resolved: true,
          body: '**Rejected** — deferred to follow-up issue #12 (see https://github.com/o/r/issues/12)',
        },
      ],
    },
  ],
];

for (const [label, overrides] of RECONCILING_SOURCES) {
  test(`collectPreMergeReadiness: naming the follow-up in ${label} reconciles it and adds no deferred-follow-up blocker`, () => {
    const { port } = deferCollectorFixture(overrides);
    const { evidence, gates } = collectDeferReport(port);
    assert.deepEqual(
      evidence.items.map((item) => [item.number, item.reconciled]),
      [[12, true]],
    );
    assert.ok(
      !gates.some((gate) => gate.startsWith('deferred-followup-')),
      gates.join(),
    );
  });
}

const DEFER_DIGEST_COMMENT =
  '<!-- idd-live-status: current -->\n\nOpen blockers: deferred-followup-unreconciled #12';

test('collectPreMergeReadiness: a trusted live status digest that lists the follow-up as an open blocker does not reconcile it', () => {
  const { port } = deferCollectorFixture({ comments: [DEFER_DIGEST_COMMENT] });
  const { evidence, gates } = collectDeferReport(port, [
    '--claim-issue',
    '7',
    '--trusted-marker-logins',
    'commenter',
  ]);
  assert.equal(evidence.items[0].reconciled, false);
  assert.ok(gates.includes('deferred-followup-unreconciled'), gates.join());
});

test('collectPreMergeReadiness: a digest-shaped comment from an untrusted author is ordinary text and still counts as naming the follow-up', () => {
  const { port } = deferCollectorFixture({ comments: [DEFER_DIGEST_COMMENT] });
  const { evidence } = collectDeferReport(port);
  assert.equal(evidence.items[0].reconciled, true);
});

test('collectPreMergeReadiness: a number that only resembles the follow-up (#120, another repository) does not reconcile it', () => {
  const { port } = deferCollectorFixture({
    body: 'Closes #7 and #120',
    comments: ['other/repo#12 is unrelated'],
  });
  const { evidence } = collectDeferReport(port);
  assert.equal(evidence.items[0].reconciled, false);
});

test('collectPreMergeReadiness: --claimless has no origin issue, so it performs no enumeration read and adds no deferred-follow-up blocker', () => {
  const { fixture, port } = deferCollectorFixture({
    closingIssuesReferences: [],
  });
  const { evidence, gates } = collectDeferReport(port, ['--claimless']);
  assert.deepEqual(evidence, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
  assert.ok(!gates.some((gate) => gate.startsWith('deferred-followup-')));
  assert.deepEqual(
    (fixture.readCalls ?? []).map((call) => call.method),
    ['getChangeRequestReadinessSnapshot'],
  );
});

test('collectPreMergeReadiness: an out-of-loop --claimless PR that carries closing references still has no origin issue and performs no enumeration read', () => {
  const markerBody = renderOutOfLoopMarker({
    agentId: OUT_OF_LOOP_VIEWER_LOGIN,
    prNumber: 1,
    reason: 'bootstrap',
    at: '2026-07-01T00:00:00Z',
  });
  const base = outOfLoopFakePort({
    prComments: [
      {
        id: 1,
        body: markerBody,
        createdAt: '2026-07-01T00:00:01Z',
        updatedAt: '2026-07-01T00:00:01Z',
        authorLogin: OUT_OF_LOOP_VIEWER_LOGIN,
        lastEditedAt: null,
      },
    ],
  });
  let searches = 0;
  const port: ProviderPort = {
    ...base,
    searchOpenWorkItems: () => {
      searches += 1;
      return [deferHit(12)];
    },
  };
  const report = collectPreMergeReadiness(
    OUT_OF_LOOP_ARGV,
    () => port,
    () => ({}),
  );
  assert.equal(searches, 0);
  assert.deepEqual(report.deferFollowUps, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
  assert.ok(
    !(report.blockers as { gate: string }[]).some((blocker) =>
      blocker.gate.startsWith('deferred-followup-'),
    ),
  );
});

test('collectPreMergeReadiness: a follow-up whose Refs names an unrelated issue, lacks the marker, or is closed never blocks, even when the PR closes nothing', () => {
  const { port } = deferCollectorFixture({
    closingIssuesReferences: [],
    searchResults: [
      deferHit(20, { body: followUpBody('Refs #99') }),
      deferHit(21, { body: followUpBody('Refs #7', { marker: null }) }),
      deferHit(22, { state: 'closed' }),
    ],
  });
  const { evidence, gates } = collectDeferReport(port);
  assert.deepEqual(evidence, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
  assert.ok(!gates.some((gate) => gate.startsWith('deferred-followup-')));
});

test('collectPreMergeReadiness: a follow-up that names any same-repository closing issue is attributed to that origin', () => {
  const { port } = deferCollectorFixture({
    closingIssuesReferences: [{ number: 7 }, { number: 8 }],
    searchResults: [deferHit(30, { body: followUpBody('Refs #8') })],
  });
  const { evidence } = collectDeferReport(port);
  assert.deepEqual(
    evidence.items.map((item) => [item.number, item.origin]),
    [[30, 8]],
  );
});

test('collectPreMergeReadiness: a failing search is unverified with its cause, adds deferred-followup-unverified, and never reads as zero follow-ups', () => {
  const { port } = deferCollectorFixture({
    searchOpenWorkItemsError: 'gh: HTTP 403: API rate limit exceeded',
  });
  const { report, evidence, gates } = collectDeferReport(port);
  assert.equal(evidence.checked, false);
  assert.match(evidence.unverifiedReason ?? '', /rate limit exceeded/);
  assert.deepEqual(evidence.items, []);
  assert.ok(gates.includes('deferred-followup-unverified'));
  assert.ok(!gates.includes('deferred-followup-unreconciled'));
  assert.equal(report.ready, false);
});

test('collectPreMergeReadiness: a search result at the cap is unverified', () => {
  const { port } = deferCollectorFixture({
    searchResults: Array.from({ length: GH_SEARCH_RESULT_CAP }, (_, index) => ({
      number: 2000 + index,
      state: 'open',
      labels: [],
      body: '',
    })),
  });
  const { evidence, gates } = collectDeferReport(port);
  assert.equal(evidence.checked, false);
  assert.ok(gates.includes('deferred-followup-unverified'));
});

test('collectPreMergeReadiness: the trusted config markerPrefix and authoring label name drive the search and the held flag', () => {
  const acme = '<!-- acme-authoring-defer-source: review-fix-loop-cutoff -->';
  const { fixture, port } = deferCollectorFixture({
    searchResults: [
      deferHit(40, {
        body: followUpBody('Refs #7', { marker: acme }),
        labels: [{ name: 'hold' }],
      }),
      deferHit(41),
    ],
  });
  const { evidence } = collectDeferReport(port, ['--claim-issue', '7'], {
    markerPrefix: 'acme',
    issueAuthoring: { authoringLabelName: 'hold' },
  });
  assert.deepEqual(
    evidence.items.map((item) => item.number),
    [40],
  );
  const search = (fixture.readCalls ?? []).find(
    (call) => call.method === 'searchOpenWorkItems',
  );
  assert.ok(search, 'expected one enumeration read');
  assert.equal(
    (search.args[0] as { matchBody: string }).matchBody,
    'acme-authoring-defer-source',
  );
  const held = (
    evidence as unknown as { items: { heldByAuthoringLabel: boolean }[] }
  ).items[0].heldByAuthoringLabel;
  assert.equal(held, true);
});

test('collectPreMergeReadiness: an empty search adds no deferred-follow-up gate and the report carries a verified empty section', () => {
  const { port } = deferCollectorFixture({ searchResults: [] });
  const { evidence, gates } = collectDeferReport(port);
  assert.deepEqual(evidence, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
  assert.ok(!gates.some((gate) => gate.startsWith('deferred-followup-')));
});

// kurone-kito/idd-skill#3885: the live two-sentence Codex usage-limit notice.
const CODEX_LIVE_NOTICE_3885 =
  'You have reached your Codex usage limits for code reviews. You can see your limits in the [Codex usage dashboard](https://chatgpt.com/codex/cloud/settings/usage).\nTo continue using code reviews, you can upgrade your account or add credits to your account and enable them for code reviews in your [settings](https://chatgpt.com/codex/cloud/settings/code-review).';

test('isAdvisoryNonReviewNotice matches the live two-sentence Codex usage-limit notice (#3885)', () => {
  assert.equal(isAdvisoryNonReviewNotice(CODEX_LIVE_NOTICE_3885), true);
});

test('isAdvisoryNonReviewNotice rejects a review that embeds the live notice after a narrative lead-in (#3885)', () => {
  const embedded = `Retry logic looks right overall. ${CODEX_LIVE_NOTICE_3885.replace(/\n/g, ' ')}`;
  assert.equal(isAdvisoryNonReviewNotice(embedded), false);
});

test('the Codex notice gap bound is 60 characters: a 70-character gap is rejected and a 60-character gap accepted (#3885)', () => {
  const withGap = (fill: number) =>
    CODEX_LIVE_NOTICE_3885.replace(
      ' or add credits to your account and ',
      ` ${'x'.repeat(fill)} `,
    );
  assert.equal(isAdvisoryNonReviewNotice(withGap(68)), false);
  assert.equal(isAdvisoryNonReviewNotice(withGap(58)), true);
});

test('the Codex notice settings tail accepts only the whole plain or linked forms (#3885)', () => {
  const linked =
    ' in your [settings](https://chatgpt.com/codex/cloud/settings/code-review).';
  assert.equal(
    isAdvisoryNonReviewNotice(
      CODEX_LIVE_NOTICE_3885.replace(linked, ' in your settings.'),
    ),
    true,
  );
  assert.equal(
    isAdvisoryNonReviewNotice(
      CODEX_LIVE_NOTICE_3885.replace(linked, ' in your [settings.'),
    ),
    false,
  );
  assert.equal(
    isAdvisoryNonReviewNotice(
      CODEX_LIVE_NOTICE_3885.replace(
        linked,
        ' in your settings](https://chatgpt.com/codex/cloud/settings/code-review).',
      ),
    ),
    false,
  );
});

// #3873: the merge side names why a forced handoff for the active claim was
// refused, and the claim-ownership blocker carries that cause only when the
// report field is present.
const REFUSED_HANDOFF_OPTIONS = {
  trustedMarkerLogins: ['cli-old', 'cli-new', 'kurone-kito', 'attacker'],
  forcedHandoffEnabled: true,
  expectedLinkedPrs: ['#359'],
  prFirstCommitAt: '2026-05-12T10:00:00Z',
};

test('merge-side summary names the cause of a refused forced handoff for the active claim', () => {
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent(), wgHandoffEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    {
      ...REFUSED_HANDOFF_OPTIONS,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    capture,
  );
  assert.deepEqual(
    capture.ignoredForcedHandoffs?.map((entry) => ({
      oldClaimId: entry.oldClaimId,
      cause: entry.cause,
    })),
    [
      {
        oldClaimId: 'claim-20260512T090000Z-337-old',
        cause: 'issue-only-not-before-first-commit',
      },
    ],
  );
});

test('merge-side summary reports an unauthorized forced handoff with its authorization reason', () => {
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent(), wgHandoffEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    { ...REFUSED_HANDOFF_OPTIONS, authorizedForcedHandoffLogins: [] },
    capture,
  );
  assert.deepEqual(
    capture.ignoredForcedHandoffs?.map((entry) => entry.cause),
    ['forced-by-unauthorized'],
  );
});

test('merge-side summary adds no ignored-handoff field when no marker was refused', () => {
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    { ...REFUSED_HANDOFF_OPTIONS, forcedHandoffEnabled: false },
    capture,
  );
  assert.equal('ignoredForcedHandoffs' in capture, false);
});

test('claim-ownership blocker names the ignored-handoff cause only when the field is present', () => {
  const ownership = (report: Record<string, unknown>) =>
    computePreMergeReadinessBlockers(report).find(
      (blocker) => blocker.gate === 'claim-ownership',
    )?.detail;
  const claim = { matchesExpectedClaim: false, reason: 'claim-id-mismatch' };
  assert.equal(
    ownership({ claim }),
    'claim ownership does not match (reason="claim-id-mismatch")',
  );
  assert.equal(
    ownership({
      claim,
      ignoredForcedHandoffs: [
        {
          oldClaimId: 'claim-old',
          newClaimId: 'claim-new',
          cause: 'pr-scope-mismatch',
        },
      ],
    }),
    'claim ownership does not match (reason="claim-id-mismatch"); ignored forced-handoff: pr-scope-mismatch',
  );
});

test('merge-side summary does not report a refused handoff whose old agent differs from the active claim', () => {
  // Same claim id, different old agent: not the active claim's identity, so
  // the marker is never a refusal of the active claim and must not be listed.
  const event = wgHandoffEvent();
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([
      wgClaimEvent(),
      {
        ...event,
        body: event.body.replace(
          '"old-agent-id":"cli-old"',
          '"old-agent-id":"someone-else"',
        ),
      },
    ]) as Parameters<typeof summarizeClaimValidationImpl>[0],
    {
      ...REFUSED_HANDOFF_OPTIONS,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    capture,
  );
  assert.equal('ignoredForcedHandoffs' in capture, false);
});

test('claim-ownership blocker skips malformed ignored-handoff entries instead of throwing', () => {
  const claim = { matchesExpectedClaim: false, reason: 'claim-id-mismatch' };
  const detail = computePreMergeReadinessBlockers({
    claim,
    ignoredForcedHandoffs: [
      null,
      'not-an-entry',
      { cause: '' },
      { cause: 'pr-scope-mismatch' },
    ],
  }).find((blocker) => blocker.gate === 'claim-ownership')?.detail;
  assert.equal(
    detail,
    'claim ownership does not match (reason="claim-id-mismatch"); ignored forced-handoff: pr-scope-mismatch',
  );
});

test('a reused trace capture drops an ignored-handoff field from an earlier evaluation', () => {
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent(), wgHandoffEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    { ...REFUSED_HANDOFF_OPTIONS, authorizedForcedHandoffLogins: [] },
    capture,
  );
  assert.ok(capture.ignoredForcedHandoffs);
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    { ...REFUSED_HANDOFF_OPTIONS, forcedHandoffEnabled: false },
    capture,
  );
  assert.equal('ignoredForcedHandoffs' in capture, false);
});

test('buildPreMergeReadinessSummary carries an ignored handoff for the active claim as a top-level field', () => {
  // End to end: a refused handoff for the active claim reaches the report, and
  // the claim is still the one the fixture expects, so ownership still matches.
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const claimed = fixture.input.claimEvents[0];
  const branch = /branch: (\S+)/.exec(String(claimed.body))?.[1] ?? '';
  const handoff = {
    author: { login: 'kurone-kito' },
    createdAt: '2026-05-12T00:00:00Z',
    lastEditedAt: null,
    body: renderForcedHandoffComment({
      oldAgentId: 'github-copilot-cli',
      oldClaimId: 'claim-123',
      newAgentId: 'github-copilot-cli-new',
      newClaimId: 'claim-456',
      branch,
      forcedBy: 'kurone-kito',
      reason: 'handoff',
      timestamp: '2026-05-12T00:00:00Z',
      contextScope: 'issue-only',
    }),
  };
  const summary = buildPreMergeReadinessSummary(
    { ...fixture.input, claimEvents: [claimed, handoff] },
    fixture.options,
  );
  assert.deepEqual(summary.ignoredForcedHandoffs, [
    {
      oldClaimId: 'claim-123',
      newClaimId: 'claim-456',
      cause: 'forced-by-unauthorized',
    },
  ]);
  assert.equal(
    (summary.claim as { matchesExpectedClaim: boolean }).matchesExpectedClaim,
    true,
  );
});

test('merge-side summary reports an authorized handoff refused while the mode is disabled as mode-disabled', () => {
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent(), wgHandoffEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    {
      ...REFUSED_HANDOFF_OPTIONS,
      forcedHandoffEnabled: false,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    capture,
  );
  assert.deepEqual(
    capture.ignoredForcedHandoffs?.map((entry) => entry.cause),
    ['mode-disabled'],
  );
});

test('merge-side summary reports a relayed, authorized handoff with its gate cause, not an author mismatch', () => {
  // The merge side leaves the author-match check off (a maintainer-authorized
  // handoff may be relayed by automation), so the gate cause is what applies.
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([
      wgClaimEvent(),
      wgHandoffEvent({ author: 'attacker' }),
    ]) as Parameters<typeof summarizeClaimValidationImpl>[0],
    {
      ...REFUSED_HANDOFF_OPTIONS,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    capture,
  );
  assert.deepEqual(
    capture.ignoredForcedHandoffs?.map((entry) => entry.cause),
    ['issue-only-not-before-first-commit'],
  );
});

test('merge-side summary names first-commit-time-unknown when no first-commit time is supplied', () => {
  const capture: ClaimValidationTraceCapture = {};
  summarizeClaimValidationImpl(
    withClaimEditState([wgClaimEvent(), wgHandoffEvent()]) as Parameters<
      typeof summarizeClaimValidationImpl
    >[0],
    {
      ...REFUSED_HANDOFF_OPTIONS,
      prFirstCommitAt: null,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    capture,
  );
  assert.deepEqual(
    capture.ignoredForcedHandoffs?.map((entry) => entry.cause),
    ['first-commit-time-unknown'],
  );
});

test('every ignored-handoff cause the merge report produces is in the published schema enum', () => {
  // The schema is the published contract, so a cause the code can emit must be
  // one the schema accepts. Cover each merge-side refusal the tests exercise.
  const schema = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL('../schemas/pre-merge-readiness.schema.json', import.meta.url),
      ),
      'utf8',
    ),
  ) as {
    properties: {
      ignoredForcedHandoffs: {
        items: { properties: { cause: { enum: string[] } } };
      };
    };
  };
  const allowed = new Set(
    schema.properties.ignoredForcedHandoffs.items.properties.cause.enum,
  );
  const scenarios = [
    {
      ...REFUSED_HANDOFF_OPTIONS,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    { ...REFUSED_HANDOFF_OPTIONS, authorizedForcedHandoffLogins: [] },
    {
      ...REFUSED_HANDOFF_OPTIONS,
      forcedHandoffEnabled: false,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
    {
      ...REFUSED_HANDOFF_OPTIONS,
      prFirstCommitAt: null,
      authorizedForcedHandoffLogins: ['kurone-kito'],
    },
  ];
  for (const options of scenarios) {
    const capture: ClaimValidationTraceCapture = {};
    summarizeClaimValidationImpl(
      withClaimEditState([wgClaimEvent(), wgHandoffEvent()]) as Parameters<
        typeof summarizeClaimValidationImpl
      >[0],
      options,
      capture,
    );
    for (const entry of capture.ignoredForcedHandoffs ?? []) {
      assert.ok(
        allowed.has(entry.cause),
        `cause ${entry.cause} is not in the schema enum`,
      );
    }
  }
});

// #3998: the merge gate judges an issue-only forced handoff against the
// earliest first commit over every open PR that backs the claim, not only the
// PR being merged. These cases run collectPreMergeReadiness end to end. The gh
// stub answers the collaborator-permission read that backs the forcedBy
// authority check, which the fake provider does not serve.
const FORCED_HANDOFF_GH_STUB = [
  "const joined = process.argv.join(' ');",
  'if (/\\/collaborators\\/[^ ]+\\/permission/.test(joined)) {',
  "  process.stdout.write(JSON.stringify({ permission: 'admin', role_name: 'admin' }) + '\\n');",
  '  process.exit(0);',
  '}',
  "process.stderr.write('unexpected gh call: ' + joined + '\\n');",
  'process.exit(1);',
].join('\n');

function forcedHandoffMergeFakePort(options: {
  scope: 'issue-only' | 'issue-plus-pr';
  earlierLinkedPr: boolean;
  linkedLookupFails: boolean;
  claimless?: boolean;
  restReviews?: unknown[];
  graphQlReviews?: ProviderReviewClauseNode[];
  prRequestMarker?: string;
}): ProviderPort {
  const handoffPayload = {
    oldAgentId: 'copilot',
    oldClaimId: 'claim-old',
    newAgentId: 'copilot',
    newClaimId: 'claim-new',
    branch: 'issue/7-task',
    forcedBy: 'maintainer',
    reason: 'handoff',
    timestamp: '2026-05-12T10:01:00Z',
    contextScope: options.scope,
    ...(options.scope === 'issue-plus-pr' ? { linkedPr: '1' } : {}),
  };
  return createFakeProviderAdapter({
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: options.claimless ? [] : [{ number: 7 }],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: {
        reviews: options.graphQlReviews ?? [],
        headCommittedAt: '2026-05-12T10:30:00Z',
      },
    },
    reviews: { 1: options.restReviews ?? [] },
    repositoryDefaultBranch: 'main',
    comments: {
      ...(options.prRequestMarker
        ? {
            1: [
              {
                id: 99,
                body: options.prRequestMarker,
                createdAt: '2026-05-12T00:00:00Z',
                updatedAt: '2026-05-12T00:00:00Z',
                authorLogin: 'kurone-kito',
                lastEditedAt: null,
              },
            ],
          }
        : {}),
      7: [
        {
          id: 1,
          body: '<!-- claimed-by: copilot claim-old supersedes: none 2026-05-12T10:00:00Z branch: issue/7-task -->\n\n_copilot: issue claim — IDD automation marker. Do not edit._',
          createdAt: '2026-05-12T10:00:00Z',
          updatedAt: '2026-05-12T10:00:00Z',
          authorLogin: 'kurone-kito',
          lastEditedAt: null,
        },
        {
          id: 2,
          body: `<!-- forced-handoff: ${JSON.stringify(handoffPayload)} -->\n\n_maintainer: forced handoff — IDD automation marker. Do not edit._`,
          createdAt: '2026-05-12T10:01:00Z',
          updatedAt: '2026-05-12T10:01:00Z',
          authorLogin: 'maintainer',
          lastEditedAt: null,
        },
      ],
    },
    closingPullRequestPages: {
      7: [
        {
          nodes: [{ state: 'OPEN', number: 2, repository: 'o/r' }],
          hasNextPage: false,
          endCursor: null,
        },
      ],
    },
    closingPullRequestPageErrors: options.linkedLookupFails
      ? { 7: 'simulated linked-PR lookup failure' }
      : undefined,
    changeRequestCommits: {
      1: [{ commit: { committer: { date: '2026-05-12T10:30:00Z' } } }],
      2: [
        {
          commit: {
            committer: {
              date: options.earlierLinkedPr
                ? '2026-05-12T09:30:00Z'
                : '2026-05-12T10:30:30Z',
            },
          },
        },
      ],
    },
  } as never);
}

function collectForcedHandoffMerge(port: ProviderPort) {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    return collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claim-issue',
        '7',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      () =>
        ({
          forcedHandoff: { mode: 'human-gated' },
          trustedMarkerActors: ['kurone-kito', 'maintainer'],
        }) as never,
    ) as unknown as {
      claim: { activeClaim?: { claimId?: string } };
      ignoredForcedHandoffs?: { cause: string }[];
    };
  } finally {
    restore();
  }
}

test('#3998: merge gate honors an issue-only handoff that predates every open PR backing the claim', () => {
  const report = collectForcedHandoffMerge(
    forcedHandoffMergeFakePort({
      scope: 'issue-only',
      earlierLinkedPr: false,
      linkedLookupFails: false,
    }),
  );
  assert.equal(report.claim.activeClaim?.claimId, 'claim-new');
});

test('#3998: merge gate refuses an issue-only handoff that postdates an earlier open PR backing the claim', () => {
  const report = collectForcedHandoffMerge(
    forcedHandoffMergeFakePort({
      scope: 'issue-only',
      earlierLinkedPr: true,
      linkedLookupFails: false,
    }),
  );
  assert.equal(report.claim.activeClaim?.claimId, 'claim-old');
  assert.deepEqual(
    report.ignoredForcedHandoffs?.map((entry) => entry.cause),
    ['issue-only-not-before-first-commit'],
  );
});

test('#3998: merge gate fails an issue-only handoff closed when the linked-PR lookup fails', () => {
  const report = collectForcedHandoffMerge(
    forcedHandoffMergeFakePort({
      scope: 'issue-only',
      earlierLinkedPr: false,
      linkedLookupFails: true,
    }),
  );
  assert.equal(report.claim.activeClaim?.claimId, 'claim-old');
  assert.deepEqual(
    report.ignoredForcedHandoffs?.map((entry) => entry.cause),
    ['first-commit-time-unknown'],
  );
});

test('#3998: an issue-plus-PR handoff does not depend on the linked-PR lookup', () => {
  const report = collectForcedHandoffMerge(
    forcedHandoffMergeFakePort({
      scope: 'issue-plus-pr',
      earlierLinkedPr: false,
      linkedLookupFails: true,
    }),
  );
  assert.equal(report.claim.activeClaim?.claimId, 'claim-new');
});

// kurone-kito/idd-skill#4717: the builder sets the injected, claim-bound
// recovery object before its ready rollup, so the embedded ready agrees with
// the stale-request-recovery gate. The clean fixture is claim-bound
// (claim-123 / github-copilot-cli) and on-head; withCopilotCommit moves the
// Copilot review to another commit to make the head off-head.
function withCopilotCommit<T extends object>(input: T, commit: string): T {
  const reviews = (
    input as { reviews: Array<Record<string, unknown>> }
  ).reviews.map((review) =>
    (review.author as { login?: string } | undefined)?.login ===
    'copilot-pull-request-reviewer[bot]'
      ? { ...review, commitId: commit }
      : review,
  );
  return { ...input, reviews } as T;
}

test('#4717: the readiness builder carries the injected claim-bound recovery object and gates its off-head ready', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const seen: Array<Record<string, unknown>> = [];
  const verdict = { action: 'attempt', reason: 'recovery-attempt-eligible' };
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(
        withCopilotCommit(
          fixture.input,
          '2222222222222222222222222222222222222222',
        ),
        {
          ...fixture.options,
          evaluateStaleRequestRecovery: (evidence) => {
            seen.push(evidence as unknown as Record<string, unknown>);
            return verdict;
          },
        },
      ),
    ),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].currentHeadReviewExists, false);
  assert.deepEqual(summary.staleRequestRecovery, verdict);
  assert.ok(
    blockerNamed(summary, 'stale-request-recovery'),
    JSON.stringify(summary.blockers),
  );
  assert.equal(summary.ready, false);
  assert.equal(summary.ready, summary.blockers.length === 0);
  assert.deepEqual(validate(summary, readinessSchema), []);
});

test('#4879: an on-head claim-bound report gates a present attempt recovery object', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(fixture.input, {
        ...fixture.options,
        evaluateStaleRequestRecovery: () => ({
          action: 'attempt',
          reason: 'recovery-attempt-eligible',
        }),
      }),
    ),
  );
  assert.equal(summary.staleRequestRecovery.action, 'attempt');
  assert.ok(blockerNamed(summary, 'stale-request-recovery'));
  assert.equal(summary.ready, false);
});

test('#4879: an on-head claim-bound report keeps the cap-exhausted recovery hold', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(fixture.input, {
        ...fixture.options,
        evaluateStaleRequestRecovery: () => ({
          action: 'cap-exhausted',
          reason: 'recovery-cap-exhausted',
        }),
      }),
    ),
  );
  assert.ok(blockerNamed(summary, 'stale-request-recovery'));
  assert.equal(summary.ready, false);
});

test('#4878: a claim-id-only report blocks on-head and off-head without recovery evidence', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const cases = [
    { name: 'on-head', input: fixture.input },
    {
      name: 'off-head',
      input: withCopilotCommit(
        fixture.input,
        '2222222222222222222222222222222222222222',
      ),
    },
  ];

  for (const { name, input } of cases) {
    const summary = JSON.parse(
      JSON.stringify(
        buildPreMergeReadinessSummary(input, {
          ...fixture.options,
          expectedAgentId: '',
        }),
      ),
    );
    assert.equal(
      'staleRequestRecovery' in summary,
      false,
      `${name}: the collector does not synthesize recovery evidence`,
    );
    assert.ok(
      blockerNamed(summary, 'stale-request-recovery'),
      `${name}: ${JSON.stringify(summary.blockers)}`,
    );
    const blocker = blockerNamed(summary, 'stale-request-recovery');
    assert.ok(blocker, `${name}: expected a stale-request-recovery blocker`);
    assert.ok(typeof blocker.detail === 'string');
    assert.match(
      blocker.detail,
      /--agent-id/,
      `${name}: blocker should explain the recovery path`,
    );
    assert.equal(summary.ready, false, name);
    assert.deepEqual(validate(summary, readinessSchema), []);
  }
});

test('#4878: a claimless report omits recovery evidence without this blocker', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(fixture.input, {
        ...fixture.options,
        claimless: true,
      }),
    ),
  );
  assert.equal('staleRequestRecovery' in summary, false);
  assert.equal(blockerNamed(summary, 'stale-request-recovery'), undefined);
});

test('#4879: a malformed injected recovery object fails the gate closed on either head', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  for (const [name, input] of [
    ['on-head', fixture.input],
    [
      'off-head',
      withCopilotCommit(
        fixture.input,
        '2222222222222222222222222222222222222222',
      ),
    ],
  ] as const) {
    const summary = JSON.parse(
      JSON.stringify(
        buildPreMergeReadinessSummary(input, {
          ...fixture.options,
          evaluateStaleRequestRecovery: () => ({ action: 'not-applicable' }),
        }),
      ),
    );
    assert.ok(blockerNamed(summary, 'stale-request-recovery'), name);
    assert.equal(summary.ready, false, name);
  }
});

test('#4879: an absent recovery object gates only the off-head claim-bound report', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const cases = [
    { name: 'on-head', input: fixture.input, blocked: false },
    {
      name: 'off-head',
      input: withCopilotCommit(
        fixture.input,
        '2222222222222222222222222222222222222222',
      ),
      blocked: true,
    },
  ] as const;
  for (const { name, input, blocked } of cases) {
    const summary = JSON.parse(
      JSON.stringify(buildPreMergeReadinessSummary(input, fixture.options)),
    );
    assert.equal('staleRequestRecovery' in summary, false, name);
    assert.equal(
      Boolean(blockerNamed(summary, 'stale-request-recovery')),
      blocked,
      name,
    );
    if (blocked) assert.equal(summary.ready, false, name);
  }
});

// kurone-kito/idd-skill#4717: both lite advisory-wait copies validate the
// off-head recovery object (presence, the supported action, and a non-empty
// reason) in their stop-and-ask list before routing. Whitespace is normalized
// so the check survives re-wrapping.
test('#4717: both lite advisory-wait copies validate the off-head recovery object before routing', () => {
  // The off-head shape rule, plus the presence and guardrail wording that the
  // same file must keep (the byte budget forbids dropping them).
  const required = [
    '- Off-head, `staleRequestRecovery` must be an object with exactly `action` (`attempt`, `cap-exhausted`, or `not-applicable`) and a non-empty `reason`; else stop and ask before routing.',
    'include `staleRequestRecovery`; reject unbound output.',
    'never by hand from raw timestamps',
    'Otherwise (`outcome` is `WAIT`, or any other non-terminal value), keep polling.',
    '`advisoryWait.secondaryBotLogin` accepts one login or a list.',
  ];
  for (const doc of [
    'idd-template/.github/instructions/lite/idd-advisory-wait-lite.instructions.md',
    '.github/instructions/lite/idd-advisory-wait-lite.instructions.md',
  ]) {
    const text = readFileSync(
      fileURLToPath(new URL(`../${doc}`, import.meta.url)),
      'utf8',
    ).replace(/\s+/g, ' ');
    for (const sentence of required) {
      assert.ok(text.includes(sentence), `${doc}: ${sentence}`);
    }
  }
});

// kurone-kito/idd-skill#4717: the on-head branch of currentHeadReviewExists,
// with the real classifier. The forced inputs make the non-pending path reach
// the elapsed-budget check, so only a true currentHeadReviewExists yields
// not-applicable. An inverted comparison would yield attempt and fail here.
test('#4717: a completed current-head review reaches the real classifier as currentHeadReviewExists and stays not-applicable', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const seen: Array<Record<string, unknown>> = [];
  const summary = JSON.parse(
    JSON.stringify(
      buildPreMergeReadinessSummary(fixture.input, {
        ...fixture.options,
        evaluateStaleRequestRecovery: (evidence) => {
          seen.push(evidence as unknown as Record<string, unknown>);
          return evaluateStaleRequestRecoveryAction({
            ...evidence,
            sameHeadMarkerPresent: true,
            sameHeadRequestMarkerPresent: true,
            copilotPendingCoversHead: false,
            elapsedMinutes: 999,
            settledWindowMinutes: 10,
            remainingBudget: 2,
            activeClaimProvided: true,
            copilotDeclinedHead: false,
          });
        },
      }),
    ),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].currentHeadReviewExists, true);
  assert.deepEqual(summary.staleRequestRecovery, {
    action: 'not-applicable',
    reason: 'proven-covers-head',
  });
  assert.equal(blockerNamed(summary, 'stale-request-recovery'), undefined);
});

// kurone-kito/idd-skill#4717: the collector wiring. The forced-handoff port has
// no Copilot review, so its head is off-head, and the claim arguments are the
// only thing that changes between the three runs below.
function collectRecoveryWiringReport(
  port: ProviderPort,
  claimArgs: string[],
): Record<string, unknown> {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    return collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
        ...claimArgs,
      ],
      () => port,
      () =>
        ({
          forcedHandoff: { mode: 'human-gated' },
          trustedMarkerActors: ['kurone-kito', 'maintainer'],
        }) as never,
    ) as unknown as Record<string, unknown>;
  } finally {
    restore();
  }
}

test('#4717: the collector sets the recovery object only for a claim-bound run', () => {
  const portFor = () =>
    forcedHandoffMergeFakePort({
      scope: 'issue-only',
      earlierLinkedPr: false,
      linkedLookupFails: false,
    });
  const claimBound = collectRecoveryWiringReport(portFor(), [
    '--claim-issue',
    '7',
    '--claim-id',
    'claim-new',
    '--agent-id',
    'copilot',
  ]);
  assert.deepEqual(claimBound.staleRequestRecovery, {
    action: 'not-applicable',
    reason: 'not-pending',
  });
  const claimIdOnly = collectRecoveryWiringReport(portFor(), [
    '--claim-issue',
    '7',
    '--claim-id',
    'claim-new',
  ]);
  assert.equal('staleRequestRecovery' in claimIdOnly, false);
  // --claimless needs a PR with no closing references, so it gets its own port.
  const claimlessPort = createFakeProviderAdapter({
    changeRequestReadinessSnapshots: {
      1: {
        headSha: 'a'.repeat(40),
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 1: [] },
    reviewsWithHeadCommitDate: {
      1: { reviews: [], headCommittedAt: '2026-05-12T10:30:00Z' },
    },
    repositoryDefaultBranch: 'main',
    comments: {},
    closingPullRequestPages: {},
    changeRequestCommits: {
      1: [{ commit: { committer: { date: '2026-05-12T10:30:00Z' } } }],
    },
  } as never);
  const claimless = collectRecoveryWiringReport(claimlessPort, ['--claimless']);
  assert.equal('staleRequestRecovery' in claimless, false);
});

// #4717: REST/submittedAt order can disagree with the absolute-latest
// GraphQL review after a force-push/revert. The collector's GraphQL commit
// must drive both currentHeadReviewExists and the shared off-head blocker.
test('#4717: collector recovery classification and gate use the same GraphQL review after a force-push reorder', () => {
  const headSha = 'a'.repeat(40);
  const offHeadSha = 'b'.repeat(40);
  const requestMarker = `advisory-wait: kurone-kito ${headSha} 2026-05-12T00:00:00Z`;
  const restReview = (commitId: string, submittedAt: string) => ({
    user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
    state: 'COMMENTED',
    commit_id: commitId,
    submitted_at: submittedAt,
    body: MINIMAL_V2_REVIEW_BODY,
  });
  const graphQlReview = (
    commitId: string,
    submittedAt: string,
    id: string,
  ): ProviderReviewClauseNode => ({
    id,
    authorLogin: 'copilot-pull-request-reviewer[bot]',
    authorTypename: 'Bot',
    state: 'COMMENTED',
    commitId,
    submittedAt,
    commentCount: 0,
    body: '',
  });
  const claimArgs = [
    '--claim-issue',
    '7',
    '--claim-id',
    'claim-new',
    '--agent-id',
    'copilot',
  ];

  const graphQlOffHead = collectRecoveryWiringReport(
    forcedHandoffMergeFakePort({
      scope: 'issue-only',
      earlierLinkedPr: false,
      linkedLookupFails: false,
      prRequestMarker: requestMarker,
      // REST says HEAD is covered by the later timestamp. GraphQL's final
      // row is an older off-head review, as after a force-push/revert.
      restReviews: [
        restReview(offHeadSha, '2026-05-12T10:45:00Z'),
        restReview(headSha, '2026-05-12T10:50:00Z'),
      ],
      graphQlReviews: [
        graphQlReview(headSha, '2026-05-12T10:50:00Z', 'head-review'),
        graphQlReview(offHeadSha, '2026-05-12T10:45:00Z', 'off-head-review'),
      ],
    }),
    claimArgs,
  );
  assert.equal(advisoryWaitOf(graphQlOffHead).lastCopilotCommit, offHeadSha);
  assert.deepEqual(graphQlOffHead.staleRequestRecovery, {
    action: 'attempt',
    reason: 'non-pending-recovery-attempt-eligible',
  });
  assert.ok(blockerNamed(graphQlOffHead, 'stale-request-recovery'));

  const graphQlOnHead = collectRecoveryWiringReport(
    forcedHandoffMergeFakePort({
      scope: 'issue-only',
      earlierLinkedPr: false,
      linkedLookupFails: false,
      prRequestMarker: requestMarker,
      // REST's timestamp order says off-head; the last GraphQL row proves
      // that the latest completed review actually covers this HEAD.
      restReviews: [
        restReview(headSha, '2026-05-12T10:45:00Z'),
        restReview(offHeadSha, '2026-05-12T10:50:00Z'),
      ],
      graphQlReviews: [
        graphQlReview(offHeadSha, '2026-05-12T10:50:00Z', 'off-head-review'),
        graphQlReview(headSha, '2026-05-12T10:45:00Z', 'head-review'),
      ],
    }),
    claimArgs,
  );
  assert.equal(advisoryWaitOf(graphQlOnHead).lastCopilotCommit, headSha);
  assert.deepEqual(graphQlOnHead.staleRequestRecovery, {
    action: 'not-applicable',
    reason: 'proven-covers-head',
  });
  assert.equal(
    blockerNamed(graphQlOnHead, 'stale-request-recovery'),
    undefined,
  );

  // A GraphQL/REST ordering disagreement must not change claim-id-only or
  // claimless reports: those runs do not evaluate stale-request recovery, so
  // their shared advisoryWait field remains based on the collector's REST
  // evidence.
  const nonClaimModes = [
    {
      name: 'claim-id-only',
      claimArgs: ['--claim-issue', '7', '--claim-id', 'claim-new'],
      claimless: false,
    },
    {
      name: 'claimless',
      claimArgs: ['--claimless'],
      claimless: true,
    },
  ] as const;
  for (const mode of nonClaimModes) {
    const makePort = (
      restReviews: unknown[],
      graphQlReviews: ProviderReviewClauseNode[],
    ) =>
      forcedHandoffMergeFakePort({
        scope: 'issue-only',
        earlierLinkedPr: false,
        linkedLookupFails: false,
        claimless: mode.claimless,
        prRequestMarker: requestMarker,
        restReviews,
        graphQlReviews,
      });
    const restOnHead = [
      restReview(offHeadSha, '2026-05-12T10:45:00Z'),
      restReview(headSha, '2026-05-12T10:50:00Z'),
    ];
    const graphQlOffHead = [
      graphQlReview(headSha, '2026-05-12T10:50:00Z', 'head-review'),
      graphQlReview(offHeadSha, '2026-05-12T10:45:00Z', 'off-head-review'),
    ];
    const restOffHead = [
      restReview(headSha, '2026-05-12T10:45:00Z'),
      restReview(offHeadSha, '2026-05-12T10:50:00Z'),
    ];
    const graphQlOnHead = [
      graphQlReview(offHeadSha, '2026-05-12T10:50:00Z', 'off-head-review'),
      graphQlReview(headSha, '2026-05-12T10:45:00Z', 'head-review'),
    ];

    const restOnHeadReport = collectRecoveryWiringReport(
      makePort(restOnHead, graphQlOffHead),
      [...mode.claimArgs],
    );
    assert.equal(
      advisoryWaitOf(restOnHeadReport).lastCopilotCommit,
      headSha,
      `${mode.name}: GraphQL off-head result must not replace REST on-head result`,
    );
    assert.equal('staleRequestRecovery' in restOnHeadReport, false);

    const restOffHeadReport = collectRecoveryWiringReport(
      makePort(restOffHead, graphQlOnHead),
      [...mode.claimArgs],
    );
    assert.equal(
      advisoryWaitOf(restOffHeadReport).lastCopilotCommit,
      offHeadSha,
      `${mode.name}: GraphQL on-head result must not replace REST off-head result`,
    );
    assert.equal('staleRequestRecovery' in restOffHeadReport, false);
  }
});

// #5149: the base-file read, the scope-overrun candidate count, and the
// closing-set expectation for a split PR.

test('a base file above the raw-read limit is too-large, for a source path and for the sync manifest (#5342)', () => {
  const portWith = (outcome: RepositoryFileBytesOutcome) =>
    ({ getRepositoryFileBytesAtRef: () => outcome }) as unknown as ProviderPort;
  assert.deepEqual(
    readRepositoryContentAtRef(
      portWith({ outcome: 'too-large' }),
      'o',
      'r',
      'src/big.mts',
      'b',
    ),
    { outcome: 'too-large' },
  );
  assert.deepEqual(
    readRepositoryContentAtRef(
      portWith({ outcome: 'too-large' }),
      'o',
      'r',
      'audit/sync-manifest.json',
      'b',
    ),
    { outcome: 'too-large' },
  );
});

test('a base file of 5 MiB read through the raw route is returned in full (#5342)', () => {
  const bytes = Buffer.alloc(5 * 1024 * 1024, 0x62);
  bytes[bytes.length - 1] = 0x0a;
  const port = {
    getRepositoryFileBytesAtRef: () => ({ outcome: 'ok', bytes }),
  } as unknown as ProviderPort;
  const read = readRepositoryContentAtRef(port, 'o', 'r', 'src/big.mts', 'b');
  assert.equal(read.outcome, 'ok');
  if (read.outcome === 'ok') {
    assert.ok(Buffer.from(read.value, 'base64').equals(bytes));
  }
});

test('a base file read through the raw route returns its bytes as base64 (#5342)', () => {
  const portWith = (bytes: Buffer) =>
    ({
      getRepositoryFileBytesAtRef: () => ({ outcome: 'ok', bytes }),
    }) as unknown as ProviderPort;
  assert.deepEqual(
    readRepositoryContentAtRef(
      portWith(Buffer.from('a')),
      'o',
      'r',
      'src/a.mts',
      'b',
    ),
    { outcome: 'ok', value: 'YQ==' },
  );
});

test('a base file above 1 MiB counts as a candidate without a size error (#5149)', () => {
  const oversizedPath = SCOPE_OVERRUN_FILES[0] as string;
  const bigPlain = Buffer.alloc(1_200_000, 'a').toString('base64');
  const readPlainBig = (path: string) =>
    path === oversizedPath
      ? { outcome: 'ok' as const, value: bigPlain }
      : { outcome: 'not-found' as const };
  // The issue lists the M limit of eight. Nine changed paths against it: the
  // big plain file is counted, so the overrun is reported.
  const eight = scopeOverrunIssue(SCOPE_OVERRUN_FILES.slice(0, 8));
  const counted = resolveScopeOverrunReadiness(
    scopeOverrunInput({ issue: eight, readBaseFile: readPlainBig }),
  );
  assert.notEqual(counted, null);
  // The same file carrying a banner that names another source is a mirror,
  // so eight candidates remain and the audit passes.
  const mirrorText = `// idd-generated-from: src/other-source.mts\n${'a'.repeat(1_200_000)}`;
  const mirrorBig = Buffer.from(mirrorText, 'utf8').toString('base64');
  const readMirrorBig = (path: string) =>
    path === oversizedPath
      ? { outcome: 'ok' as const, value: mirrorBig }
      : { outcome: 'not-found' as const };
  assert.equal(
    resolveScopeOverrunReadiness(
      scopeOverrunInput({ issue: eight, readBaseFile: readMirrorBig }),
    ),
    null,
  );
});

test('a generated mirror is excluded from the scope-overrun count, with the same detection claimed-push uses (#5149)', () => {
  const mirror = 'src/mirror.mts';
  const mirrorText = '// idd-generated-from: src/source.mts\nexport {};\n';
  // Eight source files plus one mirror: the mirror is excluded, so the count
  // stays at the M limit of eight and the audit passes.
  const changed = [...SCOPE_OVERRUN_FILES.slice(0, 8), mirror];
  const readBaseFile = (path: string) =>
    path === mirror
      ? {
          outcome: 'ok' as const,
          value: Buffer.from(mirrorText, 'utf8').toString('base64'),
        }
      : { outcome: 'not-found' as const };
  assert.equal(
    resolveScopeOverrunReadiness(
      scopeOverrunInput({
        issue: scopeOverrunIssue(SCOPE_OVERRUN_FILES.slice(0, 8)),
        changedFiles: changed,
        readBaseFile,
      }),
    ),
    null,
  );
  assert.equal(isGeneratedMirrorOf(mirrorText, mirror), true);
  assert.equal(isGeneratedMirrorOf(mirrorText, 'src/source.mts'), false);
});

test('claimClosingExpectation: a Refs-only claim issue is not expected to close, a closing keyword or no reference keeps it expected (#5149)', () => {
  assert.equal(claimIssueExpectedToClose('Refs #7\n', 7, 'o', 'r'), false);
  assert.equal(
    claimIssueExpectedToClose('Ref #7 and more', 7, 'o', 'r'),
    false,
  );
  assert.equal(claimIssueExpectedToClose('Closes #7', 7, 'o', 'r'), true);
  assert.equal(
    claimIssueExpectedToClose('Fixes: #7\nRefs #8', 7, 'o', 'r'),
    true,
  );
  assert.equal(claimIssueExpectedToClose('', 7, 'o', 'r'), true);
  assert.equal(claimIssueExpectedToClose('Refs #70', 7, 'o', 'r'), true);
});

test('claimClosingExpectation: code and block quotes are not intent, so a quoted Closes keeps a Refs-only split (#5149, Codex PR #5203)', () => {
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\nDo not use `Closes #7` here',
      7,
      'o',
      'r',
    ),
    false,
  );
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n```\nCloses #7\n```\n', 7, 'o', 'r'),
    false,
  );
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n> Closes #7', 7, 'o', 'r'),
    false,
  );
  // A Refs that is only quoted or in code is no reference at all, so the
  // issue stays expected.
  assert.equal(claimIssueExpectedToClose('> Refs #7', 7, 'o', 'r'), true);
  assert.equal(claimIssueExpectedToClose('`Refs #7`', 7, 'o', 'r'), true);
  // A real closing keyword outside code still counts.
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n`Closes #7`\n\nCloses #7',
      7,
      'o',
      'r',
    ),
    true,
  );
  // CRLF bodies are normalized before the scan.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\r\n\r\nCloses #7\r\n', 7, 'o', 'r'),
    true,
  );
  assert.equal(
    claimIssueExpectedToClose('Refs #7\r\n> Closes #7\r\n', 7, 'o', 'r'),
    false,
  );
});

test('claimClosingExpectation: a same-repo qualified reference counts, another repository never does (#5149)', () => {
  assert.equal(claimIssueExpectedToClose('Refs o/r#7', 7, 'o', 'r'), false);
  assert.equal(claimIssueExpectedToClose('Refs O/R#7', 7, 'o', 'r'), false);
  assert.equal(claimIssueExpectedToClose('Closes o/r#7', 7, 'o', 'r'), true);
  assert.equal(claimIssueExpectedToClose('Refs other/r#7', 7, 'o', 'r'), true);
  // Owner and repo names with regex-significant characters are escaped.
  assert.equal(
    claimIssueExpectedToClose('Refs a.b-c/d_e#7', 7, 'a.b-c', 'd_e'),
    false,
  );
  assert.equal(
    claimIssueExpectedToClose('Refs axb-c/d_e#7', 7, 'a.b-c', 'd_e'),
    true,
  );
  // An empty owner or repo drops the qualifier; only the bare form counts.
  assert.equal(claimIssueExpectedToClose('Refs #7', 7, '', ''), false);
  assert.equal(claimIssueExpectedToClose('Refs o/r#7', 7, '', ''), true);
  // A closing keyword for another repository does not close this issue.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\nCloses other/r#7', 7, 'o', 'r'),
    false,
  );
});

test('claimClosingExpectation: an unmarked line after a quoted paragraph stays in the quote until a blank line or a block starter (#5149, CodeRabbit PR #5203)', () => {
  // CommonMark keeps this lazy continuation inside the quote.
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> Previous proposal:\nCloses #7',
      7,
      'o',
      'r',
    ),
    false,
  );
  // A blank line ends the quote, so the closing keyword is prose again.
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> Previous proposal:\n\nCloses #7',
      7,
      'o',
      'r',
    ),
    true,
  );
  // A heading ends the lazy paragraph, so a closing heading is prose.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n> quoted\n# Closes #7', 7, 'o', 'r'),
    true,
  );
  // A quoted heading is not a paragraph, so the next line is prose.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n> # Title\nCloses #7', 7, 'o', 'r'),
    true,
  );
  // A lazy Refs inside a quote is no reference, so the issue stays expected.
  assert.equal(
    claimIssueExpectedToClose('> quoted\nRefs #7', 7, 'o', 'r'),
    true,
  );
});

test('claimClosingExpectation: a list item ends a lazy quote continuation, and a quoted inline code paragraph still continues it (#5149, Codex and CodeRabbit PR #5203)', () => {
  // A top-level list interrupts the quote, so its reference and closing
  // keyword are prose.
  assert.equal(
    claimIssueExpectedToClose('> Background\n- Refs #7', 7, 'o', 'r'),
    false,
  );
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> Background\n- Closes #7',
      7,
      'o',
      'r',
    ),
    true,
  );
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n> quoted\n1. Closes #7', 7, 'o', 'r'),
    true,
  );
  // An ordered item other than 1 cannot interrupt a paragraph, so it stays
  // in the quote.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n> quoted\n2. Closes #7', 7, 'o', 'r'),
    false,
  );
  // A quoted paragraph that is only inline code still opens a lazy
  // continuation under CommonMark.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\n> `example`\nCloses #7', 7, 'o', 'r'),
    false,
  );
});

test('claimClosingExpectation: masked code cannot bridge a keyword and its reference, and a quoted fence stays code (#5149, Codex and CodeRabbit PR #5203)', () => {
  // A code span or a fence between the keyword and the reference is not
  // whitespace, even though masking turns it into spaces.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\nCloses `example`\n#7', 7, 'o', 'r'),
    false,
  );
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\nCloses\n```\nx\n```\n#7',
      7,
      'o',
      'r',
    ),
    false,
  );
  assert.equal(
    claimIssueExpectedToClose('Refs\n```\nx\n```\n#7', 7, 'o', 'r'),
    true,
  );
  // An open fence inside a quote is code, so an unmarked line after it is
  // top-level prose, not a lazy continuation.
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> ```\n> example\nCloses #7',
      7,
      'o',
      'r',
    ),
    true,
  );
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> ```\n> example\n> ```\nCloses #7',
      7,
      'o',
      'r',
    ),
    true,
  );
  // Real whitespace between the keyword and the reference still counts.
  assert.equal(
    claimIssueExpectedToClose('Refs #7\n\nCloses #7', 7, 'o', 'r'),
    true,
  );
  // A line with fewer quote markers ends a nested fence, so the paragraph it
  // leaves is in the outer quote and the line after it is its lazy
  // continuation (CodeRabbit, PR #5203).
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> > ```\n> quoted paragraph\nCloses #7',
      7,
      'o',
      'r',
    ),
    false,
  );
  // A fence still open at the inner depth keeps its code, so an unmarked
  // line after it is top-level prose.
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> > ```\n> > example\nCloses #7',
      7,
      'o',
      'r',
    ),
    true,
  );
  // A fence inside a list item in a quote ends with the item, so the
  // unindented quoted paragraph after it is the lazy continuation's host
  // (Codex, PR #5203).
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> - ```\n> paragraph\nCloses #7',
      7,
      'o',
      'r',
    ),
    false,
  );
  // A deeper `>` run inside an open quoted fence is literal code, not its
  // closer, so the fence stays open and the unmarked line after it is prose
  // (Codex, PR #5203).
  assert.equal(
    claimIssueExpectedToClose(
      'Refs #7\n\n> ```\n> > ```\n> example\nCloses #7',
      7,
      'o',
      'r',
    ),
    true,
  );
});

test('collectPreMergeReadiness: a split PR that names the claim issue only with Refs reports the closing set as matching (#5149)', () => {
  const base = closingSetSmokeFakePort({ closingIssuesReferences: [] });
  const port = {
    ...base,
    getChangeRequestReadinessSnapshot: (number: number) => ({
      ...base.getChangeRequestReadinessSnapshot(number),
      body: 'Split out of #6. Refs #7',
    }),
  } as ProviderPort;
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as {
    status: string;
    expected: number[];
  };
  assert.deepEqual(closingSet.expected, []);
  assert.equal(closingSet.status, 'match');
});

test('collectPreMergeReadiness: a Refs-only split whose Closes is only quoted in code expects no closing (#5149, Codex PR #5203)', () => {
  const base = closingSetSmokeFakePort({ closingIssuesReferences: [] });
  const port = {
    ...base,
    getChangeRequestReadinessSnapshot: (number: number) => ({
      ...base.getChangeRequestReadinessSnapshot(number),
      body: 'Split out of #6. Refs #7\n\nDo not use `Closes #7` here',
    }),
  } as ProviderPort;
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as {
    status: string;
    expected: number[];
  };
  assert.deepEqual(closingSet.expected, []);
  assert.equal(closingSet.status, 'match');
});

test('collectPreMergeReadiness: a Refs-only split whose closing set still reports the claim issue does not match (#5149)', () => {
  const base = closingSetSmokeFakePort({
    closingIssuesReferences: [{ number: 7 }],
  });
  const port = {
    ...base,
    getChangeRequestReadinessSnapshot: (number: number) => ({
      ...base.getChangeRequestReadinessSnapshot(number),
      body: 'Split out of #6. Refs #7',
    }),
  } as ProviderPort;
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as {
    status: string;
    expected: number[];
  };
  assert.deepEqual(closingSet.expected, []);
  assert.equal(closingSet.status, 'mismatch');
});

test('collectPreMergeReadiness: a PR that closes the claim issue expects it and matches the closing reference (#5149)', () => {
  const base = closingSetSmokeFakePort({
    closingIssuesReferences: [{ number: 7 }],
  });
  const port = {
    ...base,
    getChangeRequestReadinessSnapshot: (number: number) => ({
      ...base.getChangeRequestReadinessSnapshot(number),
      body: 'Closes #7',
    }),
  } as ProviderPort;
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as {
    status: string;
    expected: number[];
  };
  assert.deepEqual(closingSet.expected, [7]);
  assert.equal(closingSet.status, 'match');
});

test('collectPreMergeReadiness: a PR with no reference to the claim issue still expects it to close (#5149)', () => {
  const base = closingSetSmokeFakePort({ closingIssuesReferences: [] });
  const port = {
    ...base,
    getChangeRequestReadinessSnapshot: (number: number) => ({
      ...base.getChangeRequestReadinessSnapshot(number),
      body: 'No reference to the claim issue here.',
    }),
  } as ProviderPort;
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '1',
      '--claim-issue',
      '7',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    () => ({}),
  );
  const closingSet = report.closingSet as {
    status: string;
    expected: number[];
  };
  assert.deepEqual(closingSet.expected, [7]);
  assert.notEqual(closingSet.status, 'match');
});

// kurone-kito/idd-skill#5237: the trusted provisional read of the claimed
// source. No provisional record carries a head before merge, so a record is
// "bound" through the verified claim lineage and the live head ref.
const PROVISIONAL_ISSUE = {
  title: 'Decision source',
  body: 'Which behavior should the feature use?',
  updatedAt: '2026-05-12T09:00:00Z',
};
const PROVISIONAL_CLAIM_ID = 'claim-5237';
const PROVISIONAL_BRANCH = 'issue/7-task';
const PROVISIONAL_HEAD_SHA = 'a'.repeat(40);

function provisionalClaimComment(
  overrides: Partial<ProviderComment> = {},
  branch = PROVISIONAL_BRANCH,
): ProviderComment {
  const timestamp = '2026-05-12T10:00:00Z';
  return {
    id: 1,
    body: renderClaimedByMarker({
      agentId: 'codex-5237',
      claimId: PROVISIONAL_CLAIM_ID,
      supersedes: 'none',
      timestamp,
      branch,
    }),
    createdAt: timestamp,
    updatedAt: timestamp,
    authorLogin: 'kurone-kito',
    lastEditedAt: null,
    ...overrides,
  };
}

function provisionalClaimLineage(): ProvisionalDecisionClaim[] {
  const claim = provisionalClaimComment();
  const lineage = buildVerifiedClaimLineage({
    comments: [
      {
        id: String(claim.id),
        url: 'https://github.com/o/r/issues/7#issuecomment-1',
        body: claim.body,
        createdAt: claim.createdAt,
        authorLogin: claim.authorLogin,
        lastEditedAt: null,
        trustedAuthor: true,
      },
    ],
    completeHistory: true,
    staleAgeMs: 24 * 60 * 60 * 1000,
    trustedMarkerLogins: ['kurone-kito'],
  });
  assert.equal(lineage.status, 'ok');
  return lineage.status === 'ok'
    ? lineage.claims.map((entry) => ({
        claimId: entry.claimId,
        agentId: entry.agentId,
        branch: entry.branch,
        claimedAt: entry.claimedAt,
        ...(entry.supersedes === undefined
          ? {}
          : { supersedes: entry.supersedes }),
      }))
    : [];
}

function provisionalSelectedEvent() {
  return {
    type: 'selected',
    question: 'Which behavior should be used?',
    selectedOption: {
      id: 'keep',
      description: 'Keep the existing behavior',
      feasibilityRationale: 'The current implementation supports this option.',
      requirementFit: 'It meets the verified requirement.',
      consequences: 'No migration is needed.',
      verification: 'Run the focused tests.',
      reversalOrMigration: 'No migration is required.',
      rationale: 'It matches the current evidence.',
    },
    feasibleAlternatives: [
      {
        id: 'change',
        description: 'Adopt the alternate behavior',
        feasibilityRationale: 'The repository can implement it.',
        requirementFit: 'It also meets the requirement.',
        consequences: 'It requires a migration.',
        verification: 'Validate migrated records.',
        reversalOrMigration: 'Existing records require migration.',
        comparison: 'It adds migration without improving the fit.',
        rejectionReason: 'The selected option better fits the evidence.',
      },
    ],
    executionCriteria: ['The selected behavior passes focused validation.'],
  };
}

function provisionalRecordComment(
  id: number,
  recordId: string,
  event: Record<string, unknown>,
  createdAt: string,
  overrides: Partial<ProviderComment> = {},
  titleOverride?: string,
): ProviderComment {
  const record = {
    schemaVersion: 1,
    recordId,
    source: {
      repository: 'o/r',
      issueNumber: 7,
      snapshot: {
        title: titleOverride ?? PROVISIONAL_ISSUE.title,
        bodySha256: createHash('sha256')
          .update(PROVISIONAL_ISSUE.body)
          .digest('hex'),
        updatedAt: PROVISIONAL_ISSUE.updatedAt,
      },
    },
    bundleGeneration: 1,
    decisionGeneration: 1,
    claimLineage: provisionalClaimLineage(),
    evidenceReferences: ['https://github.com/o/r/issues/7'],
    event,
  } as unknown as ProvisionalDecisionRecord;
  return {
    id,
    body: `${PROVISIONAL_DECISION_RECORD_MARKER}\n${JSON.stringify(record)}`,
    createdAt,
    updatedAt: createdAt,
    authorLogin: 'kurone-kito',
    lastEditedAt: null,
    ...overrides,
  };
}

function provisionalSelectedComment(
  overrides: Partial<ProviderComment> = {},
  titleOverride?: string,
): ProviderComment {
  return provisionalRecordComment(
    2,
    'record-selected',
    provisionalSelectedEvent(),
    '2026-05-12T10:01:00Z',
    overrides,
    titleOverride,
  );
}

function provisionalWorkStartedComment(): ProviderComment {
  return provisionalRecordComment(
    3,
    'record-started',
    {
      type: 'work-started',
      startedAt: '2026-05-12T10:02:00Z',
      planReference: 'https://github.com/o/r/issues/7#issuecomment-9',
    },
    '2026-05-12T10:03:00Z',
  );
}

function provisionalReadInput(
  comments: ProviderComment[],
  overrides: Partial<Parameters<typeof resolveProvisionalReadiness>[0]> = {},
): Parameters<typeof resolveProvisionalReadiness>[0] {
  return {
    helperRuntimeProfile: 'package-manager',
    owner: 'O',
    repo: 'R',
    issueNumber: 7,
    claimId: PROVISIONAL_CLAIM_ID,
    pullRequestNumber: 1,
    headSha: PROVISIONAL_HEAD_SHA,
    comments,
    trustedMarkerLogins: ['kurone-kito'],
    staleAgeMs: 24 * 60 * 60 * 1000,
    readIssue: () => ({ ...PROVISIONAL_ISSUE }),
    readHeadRef: () => PROVISIONAL_BRANCH,
    readMergedPullRequest: () => null,
    ...overrides,
  };
}

// A reader that must not run: the read stops before touching the provider.
const PROVISIONAL_NO_READS = {
  readIssue: () => {
    throw new Error('the issue must not be read');
  },
  readHeadRef: () => {
    throw new Error('the head ref must not be read');
  },
  readMergedPullRequest: () => {
    throw new Error('no merged pull request must be read');
  },
  replay: () => {
    throw new Error('the replay must not be called');
  },
};

test('provisional read binds one trusted, unedited record to the claim and head', () => {
  const result = resolveProvisionalReadiness(
    provisionalReadInput([
      provisionalClaimComment(),
      provisionalSelectedComment(),
    ]),
  );
  assert.deepEqual(result, {
    status: 'bound',
    source: { repository: 'o/r', issueNumber: 7 },
    pullRequestNumber: 1,
    headSha: PROVISIONAL_HEAD_SHA,
    headRef: PROVISIONAL_BRANCH,
    claimId: PROVISIONAL_CLAIM_ID,
    branch: PROVISIONAL_BRANCH,
    bundleGeneration: 1,
    decisions: [
      {
        bundleGeneration: 1,
        decisionGeneration: 1,
        status: 'selected',
        recordId: 'record-selected',
      },
    ],
  });
});

test('provisional read names the latest lifecycle record of an in-progress decision', () => {
  const result = resolveProvisionalReadiness(
    provisionalReadInput([
      provisionalClaimComment(),
      provisionalSelectedComment(),
      provisionalWorkStartedComment(),
    ]),
  );
  assert.equal(result.status, 'bound');
  assert.deepEqual(result.status === 'bound' ? result.decisions : [], [
    {
      bundleGeneration: 1,
      decisionGeneration: 1,
      status: 'in-progress',
      recordId: 'record-started',
    },
  ]);
});

test('provisional read stops closed with no record and reads nothing more', () => {
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput([provisionalClaimComment()], PROVISIONAL_NO_READS),
    ),
    { status: 'stopped', reason: 'record-missing' },
  );
});

test('provisional read stops closed on an untrusted record author', () => {
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(
        [
          provisionalClaimComment(),
          provisionalSelectedComment({ authorLogin: 'stranger' }),
        ],
        PROVISIONAL_NO_READS,
      ),
    ),
    { status: 'stopped', reason: 'record-untrusted' },
  );
});

test('provisional read refuses the history when any record was forged, even beside a valid one', () => {
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput([
        provisionalClaimComment(),
        provisionalSelectedComment(),
        provisionalWorkStartedComment(),
        provisionalRecordComment(
          4,
          'record-forged',
          { type: 'work-started' },
          '2026-05-12T10:04:00Z',
          { authorLogin: 'stranger' },
        ),
      ]),
    ),
    { status: 'stopped', reason: 'record-untrusted' },
  );
});

test('provisional read stops closed on an edited record', () => {
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(
        [
          provisionalClaimComment(),
          provisionalSelectedComment({
            lastEditedAt: '2026-05-12T10:05:00Z',
          }),
        ],
        PROVISIONAL_NO_READS,
      ),
    ),
    { status: 'stopped', reason: 'record-edited' },
  );
});

test('provisional read stops closed when the history or its inputs are unreadable', () => {
  const comments = [provisionalClaimComment(), provisionalSelectedComment()];
  const unreadable = { status: 'stopped', reason: 'history-unreadable' };
  // An unresolved edit state is unreadable, never "unedited".
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(
        [
          provisionalClaimComment(),
          provisionalSelectedComment({ lastEditedAt: undefined }),
        ],
        PROVISIONAL_NO_READS,
      ),
    ),
    unreadable,
  );
  for (const overrides of [
    { readIssue: () => null },
    { readIssue: () => ({ ...PROVISIONAL_ISSUE, title: '' }) },
    { readIssue: () => ({ ...PROVISIONAL_ISSUE, updatedAt: 'not a date' }) },
    {
      readIssue: () => {
        throw new Error('issue read failed');
      },
    },
    { readHeadRef: () => '' },
    {
      readHeadRef: () => {
        throw new Error('head ref read failed');
      },
    },
  ]) {
    assert.deepEqual(
      resolveProvisionalReadiness(provisionalReadInput(comments, overrides)),
      unreadable,
    );
  }
});

test('provisional read stops closed on a record bound to a different head', () => {
  const comments = [provisionalClaimComment(), provisionalSelectedComment()];
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(comments, {
        readHeadRef: () => 'issue/7-another-branch',
      }),
    ),
    { status: 'stopped', reason: 'head-mismatch' },
  );
});

test('provisional read stops closed when the live claim is not in the verified lineage', () => {
  const comments = [provisionalClaimComment(), provisionalSelectedComment()];
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(comments, { claimId: 'claim-someone-else' }),
    ),
    { status: 'stopped', reason: 'claim-mismatch' },
  );
  for (const claimId of ['', 'none']) {
    assert.deepEqual(
      resolveProvisionalReadiness(
        provisionalReadInput(comments, { claimId, ...PROVISIONAL_NO_READS }),
      ),
      { status: 'stopped', reason: 'claim-unverified' },
    );
  }
  // A claim marker by an untrusted author is not a verified lineage.
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput([
        provisionalClaimComment({ authorLogin: 'stranger' }),
        provisionalSelectedComment(),
      ]),
    ),
    { status: 'stopped', reason: 'claim-unverified' },
  );
});

test('provisional read reports the replay refusal codes of a stale source', () => {
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput([
        provisionalClaimComment(),
        provisionalSelectedComment({}, 'A different title'),
      ]),
    ),
    {
      status: 'stopped',
      reason: 'replay-invalid',
      replayIssues: ['source-binding-mismatch'],
    },
  );
});

test('provisional read stops closed on a completion without merged pull request proof', () => {
  const completion = provisionalRecordComment(
    4,
    'record-completed',
    {
      type: 'work-completed',
      result: {
        kind: 'merged-pull-request',
        reference: 'https://github.com/o/r/pull/9',
        verifiedAt: '2026-05-12T10:03:30Z',
        headSha: 'b'.repeat(40),
        mergeCommitSha: 'c'.repeat(40),
      },
    },
    '2026-05-12T10:04:00Z',
  );
  const comments = [
    provisionalClaimComment(),
    provisionalSelectedComment(),
    provisionalWorkStartedComment(),
    completion,
  ];
  const stopped = { status: 'stopped', reason: 'completion-unverified' };
  const requested: number[] = [];
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(comments, {
        readMergedPullRequest: (number) => {
          requested.push(number);
          return null;
        },
      }),
    ),
    stopped,
  );
  assert.deepEqual(requested, [9]);
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(comments, {
        readMergedPullRequest: (number) => ({
          number,
          merged: true,
          mergedAt: '2026-05-12T10:03:45Z',
          mergeCommitOid: 'c'.repeat(40),
          headRefOid: 'd'.repeat(40),
        }),
      }),
    ),
    stopped,
  );
  const bound = resolveProvisionalReadiness(
    provisionalReadInput(comments, {
      readMergedPullRequest: (number) => ({
        number,
        merged: true,
        mergedAt: '2026-05-12T10:03:45Z',
        mergeCommitOid: 'c'.repeat(40),
        headRefOid: 'b'.repeat(40),
      }),
    }),
  );
  assert.equal(bound.status, 'bound');
  assert.deepEqual(bound.status === 'bound' ? bound.decisions : [], [
    {
      bundleGeneration: 1,
      decisionGeneration: 1,
      status: 'confirmation-pending',
      recordId: 'record-completed',
    },
  ]);
});

test('provisional read is unavailable on the instructions-only profile and calls nothing', () => {
  const comments = [provisionalClaimComment(), provisionalSelectedComment()];
  for (const helperRuntimeProfile of [undefined, 'instructions-only']) {
    assert.deepEqual(
      resolveProvisionalReadiness(
        provisionalReadInput(comments, {
          helperRuntimeProfile,
          ...PROVISIONAL_NO_READS,
        }),
      ),
      { status: 'unavailable', reason: 'instructions-only' },
    );
  }
});

test('provisional read never throws on an unexpected failure', () => {
  const comments = [provisionalClaimComment(), provisionalSelectedComment()];
  assert.deepEqual(
    resolveProvisionalReadiness(
      provisionalReadInput(comments, {
        replay: () => {
          throw new Error('replay exploded');
        },
      }),
    ),
    { status: 'stopped', reason: 'history-unreadable' },
  );
});

function replayedDecision(
  overrides: Partial<ReplayedProvisionalDecision> & {
    lineage?: ProvisionalDecisionClaim[];
  } = {},
): ReplayedProvisionalDecision {
  const { lineage, ...rest } = overrides;
  const selection = {
    recordId: 'record-1',
    claimLineage: lineage ?? provisionalClaimLineage(),
  } as unknown as ProvisionalDecisionRecord;
  return {
    bundleGeneration: 1,
    decisionGeneration: 1,
    selection,
    status: 'selected',
    ...rest,
  };
}

function validReplay(
  status: ProvisionalDecisionReplayResult['status'],
  decisions: ReplayedProvisionalDecision[],
): ProvisionalDecisionReplayResult {
  return { valid: true, status, decisions, issues: [] };
}

test('provisional binding leaves a confirmed, reworked, or invalid history unbound', () => {
  const target = {
    claimId: PROVISIONAL_CLAIM_ID,
    headRef: PROVISIONAL_BRANCH,
    claimChain: provisionalClaimLineage(),
  };
  const cases: Array<[ProvisionalDecisionReplayResult, string]> = [
    [
      validReplay('confirmed', [replayedDecision({ status: 'confirmed' })]),
      'source-confirmed',
    ],
    [
      validReplay('rework-requested', [
        replayedDecision({ status: 'rework-requested' }),
      ]),
      'rework-pending',
    ],
    [
      validReplay('rework-authored', [
        replayedDecision({ status: 'rework-authored' }),
      ]),
      'rework-pending',
    ],
    [validReplay('none', []), 'record-missing'],
    [
      { valid: false, status: 'invalid', decisions: [], issues: [] },
      'replay-invalid',
    ],
  ];
  for (const [replay, reason] of cases) {
    assert.deepEqual(bindProvisionalDecision(replay, target), {
      bound: false,
      reason,
    });
  }
});

test('provisional binding checks every unconfirmed decision of the current bundle', () => {
  const target = {
    claimId: PROVISIONAL_CLAIM_ID,
    headRef: PROVISIONAL_BRANCH,
    claimChain: provisionalClaimLineage(),
  };
  const foreign: ProvisionalDecisionClaim[] = [
    {
      claimId: 'claim-other',
      agentId: 'codex-other',
      branch: PROVISIONAL_BRANCH,
      claimedAt: '2026-05-12T09:00:00Z',
    },
  ];
  assert.deepEqual(
    bindProvisionalDecision(
      validReplay('confirmation-pending', [
        replayedDecision({ status: 'confirmation-pending' }),
        replayedDecision({ decisionGeneration: 2, lineage: foreign }),
      ]),
      target,
    ),
    { bound: false, reason: 'claim-mismatch' },
  );
  // A confirmed decision of an older bundle, or already confirmed, is not in
  // the set that has to bind.
  const bound = bindProvisionalDecision(
    validReplay('confirmation-pending', [
      replayedDecision({ bundleGeneration: 1, lineage: foreign }),
      replayedDecision({
        bundleGeneration: 2,
        decisionGeneration: 1,
        status: 'confirmed',
        lineage: foreign,
      }),
      replayedDecision({
        bundleGeneration: 2,
        decisionGeneration: 2,
        status: 'confirmation-pending',
      }),
    ]),
    target,
  );
  assert.equal(bound.bound, true);
  assert.deepEqual(bound.bound ? bound.decisions : [], [
    {
      bundleGeneration: 2,
      decisionGeneration: 2,
      status: 'confirmation-pending',
      recordId: 'record-1',
    },
  ]);
  // A takeover claim is not followed through `supersedes`: it stays unbound.
  const takeover: ProvisionalDecisionClaim = {
    claimId: 'claim-takeover',
    agentId: 'codex-takeover',
    branch: PROVISIONAL_BRANCH,
    claimedAt: '2026-05-13T10:00:00Z',
    supersedes: PROVISIONAL_CLAIM_ID,
  };
  assert.deepEqual(
    bindProvisionalDecision(validReplay('selected', [replayedDecision()]), {
      claimId: takeover.claimId,
      headRef: PROVISIONAL_BRANCH,
      claimChain: [...provisionalClaimLineage(), takeover],
    }),
    { bound: false, reason: 'claim-mismatch' },
  );
  // A head ref that differs from the lineage claim's branch is not bound.
  assert.deepEqual(
    bindProvisionalDecision(validReplay('selected', [replayedDecision()]), {
      ...target,
      headRef: '',
    }),
    { bound: false, reason: 'head-mismatch' },
  );
});

// Collector-level cases: the report carries `provisionalRead` for a
// claim-bound run only. Only a bound read (#4532) changes the closing set: it
// keeps the claimed source out of it, and every other read leaves it as the
// ordinary claim has it.
interface ProvisionalPrOptions {
  /** The pull request body; defaults to a non-closing `Refs` line. */
  body?: string;
  title?: string;
  /** Makes the title read fail, so a protected source cannot be scanned. */
  titleReadFails?: boolean;
  commitMessages?: string[];
  closingIssuesReferences?: unknown[];
  baseRefName?: string;
  headRef?: string;
  /** Appended as `--closing-issues`. */
  closingIssues?: string;
  /** The `--claim-id` this run owns; defaults to the record's own claim. */
  claimId?: string;
}

function provisionalCollectorPort(
  comments: ProviderComment[],
  pr: ProvisionalPrOptions = {},
): ProviderPort {
  const base = forcedHandoffMergeFakePort({
    scope: 'issue-only',
    earlierLinkedPr: false,
    linkedLookupFails: false,
  });
  return {
    ...base,
    getWorkItem: (number) => {
      if (number === 1) {
        if (pr.titleReadFails) throw new Error('title read failed');
        return {
          number,
          title: pr.title ?? 'feat: a provisional source',
          body: pr.body ?? 'Refs #7',
          state: 'OPEN',
          updatedAt: '2026-05-12T09:00:00Z',
        };
      }
      return number === 7
        ? {
            number,
            title: PROVISIONAL_ISSUE.title,
            body: PROVISIONAL_ISSUE.body,
            state: 'OPEN',
            updatedAt: PROVISIONAL_ISSUE.updatedAt,
          }
        : base.getWorkItem(number);
    },
    getChangeRequestHeadRef: () => pr.headRef ?? PROVISIONAL_BRANCH,
    getChangeRequestReadinessSnapshot: (number) => ({
      ...base.getChangeRequestReadinessSnapshot(number),
      body: pr.body ?? 'Refs #7',
      baseRefName: pr.baseRefName ?? 'main',
      closingIssuesReferences: pr.closingIssuesReferences ?? [],
    }),
    listChangeRequestCommits: (number) =>
      number === 1
        ? (pr.commitMessages ?? ['feat: implement the chosen option']).map(
            (message, index) => ({
              sha: String(index + 1).padStart(40, '0'),
              commit: {
                message,
                committer: { date: '2026-05-12T10:30:00Z' },
              },
            }),
          )
        : base.listChangeRequestCommits(number),
    listWorkItemComments: (number, options) =>
      number === 7 ? comments : base.listWorkItemComments(number, options),
  };
}

/** The collected report with the two fields these tests read typed: the
 * report type carries `closingSet` as `unknown` and omits `blockers`. */
type ProvisionalCollected = ReturnType<typeof collectPreMergeReadiness> & {
  closingSet: ClosingSetEvidence;
  blockers: { gate: string; detail: string }[];
};

function collectProvisional(
  comments: ProviderComment[],
  config: Record<string, unknown>,
  options: { claimless?: boolean; pr?: ProvisionalPrOptions } = {},
): ProvisionalCollected {
  const restore = stubExecutable('gh', FORCED_HANDOFF_GH_STUB);
  try {
    const base = provisionalCollectorPort(comments, options.pr);
    // A claimless run needs a PR with no closing references.
    const port: ProviderPort = options.claimless
      ? {
          ...base,
          getChangeRequestReadinessSnapshot: (number) => ({
            ...base.getChangeRequestReadinessSnapshot(number),
            closingIssuesReferences: [],
          }),
        }
      : base;
    return collectPreMergeReadiness(
      [
        '--pr',
        '1',
        ...(options.claimless
          ? ['--claimless']
          : [
              '--claim-issue',
              '7',
              '--claim-id',
              options.pr?.claimId ?? PROVISIONAL_CLAIM_ID,
            ]),
        ...(options.pr?.closingIssues === undefined
          ? []
          : ['--closing-issues', options.pr.closingIssues]),
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-05-12T11:00:00Z',
      ],
      () => port,
      () => ({ trustedMarkerActors: ['kurone-kito'], ...config }) as never,
    ) as ProvisionalCollected;
  } finally {
    restore();
  }
}

const PROVISIONAL_HELPER_ON = { helperRuntime: { profile: 'package-manager' } };
const PROVISIONAL_BOUND_COMMENTS = () => [
  provisionalClaimComment(),
  provisionalSelectedComment(),
  provisionalWorkStartedComment(),
];

function closingSetGates(report: { blockers: { gate: string }[] }) {
  return report.blockers.filter((blocker) => blocker.gate === 'closing-set');
}

test('collectPreMergeReadiness reports the bound provisional record and keeps the source out of the closing set', () => {
  const bound = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
  );
  assert.equal(bound.provisionalRead?.status, 'bound');
  assert.equal(
    bound.provisionalRead?.status === 'bound'
      ? bound.provisionalRead.headSha
      : '',
    bound.prHeadSha,
  );
  // The source is not in the deliberate set, and a body that only refers to it
  // closes nothing, so the closing-set gate is clean.
  assert.deepEqual(bound.closingSet, {
    status: 'match',
    expected: [],
    actual: [],
    extra: [],
    missing: [],
    strayCommitCloses: [],
  });
  assert.deepEqual(closingSetGates(bound), []);
  // Nothing but the closing set differs from the ordinary claim that closes
  // its issue: the verdict and every other gate are the same.
  const ordinaryClosing = collectProvisional(
    [provisionalClaimComment()],
    PROVISIONAL_HELPER_ON,
    { pr: { body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] } },
  );
  assert.equal(bound.ready, ordinaryClosing.ready);
  assert.deepEqual(bound.blockers, ordinaryClosing.blockers);

  // A body with no mention of the source at all is also accepted, which an
  // unbound claim reports as a missing closing reference.
  const silent = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { pr: { body: 'Implements the chosen option.' } },
  );
  assert.equal(silent.closingSet.status, 'match');
  assert.deepEqual(closingSetGates(silent), []);
  const ordinarySilent = collectProvisional(
    [provisionalClaimComment()],
    PROVISIONAL_HELPER_ON,
    { pr: { body: 'Implements the chosen option.' } },
  );
  assert.equal(ordinarySilent.closingSet.status, 'mismatch');
  assert.deepEqual(ordinarySilent.closingSet.missing, [7]);

  // A claimless run has no claimed source, so the field is omitted.
  const claimless = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { claimless: true },
  );
  assert.equal('provisionalRead' in claimless, false);
});

test('collectPreMergeReadiness: an ordinary claim keeps its closing set, and an instructions-only run matches it', () => {
  const closing = {
    body: 'Closes #7',
    closingIssuesReferences: [{ number: 7 }],
  };
  const ordinary = collectProvisional(
    [provisionalClaimComment()],
    PROVISIONAL_HELPER_ON,
    { pr: closing },
  );
  assert.deepEqual(ordinary.provisionalRead, {
    status: 'stopped',
    reason: 'record-missing',
  });
  assert.equal(ordinary.closingSet.status, 'match');
  assert.deepEqual(ordinary.closingSet.expected, [7]);

  // The same record, read on the instructions-only profile, cannot bind, so
  // the closing set is the ordinary one.
  const instructionsOnly = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    {},
    { pr: closing },
  );
  assert.deepEqual(instructionsOnly.provisionalRead, {
    status: 'unavailable',
    reason: 'instructions-only',
  });
  assert.deepEqual(instructionsOnly.closingSet, ordinary.closingSet);
  assert.equal(instructionsOnly.ready, ordinary.ready);
  assert.deepEqual(instructionsOnly.blockers, ordinary.blockers);
});

test('collectPreMergeReadiness: a closing reference to a bound source blocks, from the body, the title, GitHub, a commit, or the explicit set', () => {
  const cases: Array<[string, ProvisionalPrOptions]> = [
    // GitHub's registration can lag: the body alone must block.
    ['body keyword', { body: 'Closes #7' }],
    ['qualified body keyword', { body: 'Fixes o/r#7' }],
    ['GH-N body keyword', { body: 'Resolves GH-7' }],
    ['title keyword', { title: 'feat: resolves #7' }],
    // The default merge commit copies the title verbatim, so Markdown code
    // around the keyword protects nothing there.
    ['title keyword in a code span', { title: 'feat: `Fixes #7`' }],
    // A merge commit can copy the body verbatim (the repository's merge-commit
    // message setting), where Markdown code and quotes have no meaning.
    ['body keyword in a code span', { body: 'Refs #7\n\n`Closes #7`' }],
    ['body keyword in a quote', { body: 'Refs #7\n\n> Closes #7' }],
    ['body keyword in a fence', { body: 'Refs #7\n\n```\nFixes #7\n```' }],
    [
      'registered reference',
      { body: 'Refs #7', closingIssuesReferences: [{ number: 7 }] },
    ],
    ['commit keyword', { commitMessages: ['feat: x\n\nCloses #7'] }],
    ['qualified commit keyword', { commitMessages: ['Fixes o/r#7'] }],
  ];
  for (const [label, pr] of cases) {
    const report = collectProvisional(
      PROVISIONAL_BOUND_COMMENTS(),
      PROVISIONAL_HELPER_ON,
      { pr },
    );
    assert.equal(report.provisionalRead?.status, 'bound', label);
    assert.equal(report.closingSet.status, 'mismatch', label);
    assert.equal(report.ready, false, label);
    assert.equal(closingSetGates(report).length, 1, label);
    assert.deepEqual(validate(report, readinessSchema), [], label);
  }

  assert.throws(
    () =>
      collectProvisional(PROVISIONAL_BOUND_COMMENTS(), PROVISIONAL_HELPER_ON, {
        pr: { closingIssues: '7,8' },
      }),
    /--closing-issues must not include the claimed issue number 7/,
  );
});

test('collectPreMergeReadiness: a multi-issue set may omit a bound source, and its other targets still match exactly', () => {
  const matching = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    {
      pr: {
        body: 'Closes #8\n\nCloses #9\n\nRefs #7',
        closingIssues: '8,9',
        closingIssuesReferences: [{ number: 8 }, { number: 9 }],
      },
    },
  );
  assert.equal(matching.closingSet.status, 'match');
  assert.deepEqual(matching.closingSet.expected, [8, 9]);

  const missing = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    {
      pr: {
        closingIssues: '8,9',
        closingIssuesReferences: [{ number: 8 }],
      },
    },
  );
  assert.equal(missing.closingSet.status, 'mismatch');
  assert.deepEqual(missing.closingSet.missing, [9]);
});

test('collectPreMergeReadiness: a bound source stays protected on a non-default base, and an unreadable title fails closed', () => {
  const clean = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { pr: { baseRefName: 'release/1.x' } },
  );
  assert.equal(clean.closingSet.status, 'skipped-non-default-branch');
  assert.deepEqual(closingSetGates(clean), []);

  const closing = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { pr: { baseRefName: 'release/1.x', body: 'Closes #7' } },
  );
  assert.equal(closing.closingSet.status, 'mismatch');
  assert.deepEqual(closing.closingSet.extra, [7]);
  assert.equal(closingSetGates(closing).length, 1);

  // A reference GitHub already registered (a manual link counts) blocks on a
  // non-default base too, even when no text names the source.
  const registered = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    {
      pr: {
        baseRefName: 'release/1.x',
        closingIssuesReferences: [{ number: 7 }],
      },
    },
  );
  assert.equal(registered.closingSet.status, 'mismatch');
  assert.deepEqual(registered.closingSet.extra, [7]);
  assert.equal(closingSetGates(registered).length, 1);

  const unreadable = collectProvisional(
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { pr: { titleReadFails: true } },
  );
  assert.equal(unreadable.closingSet.status, 'unavailable');
  assert.equal(closingSetGates(unreadable).length, 1);
  // The adapter turns a missing REST title into an empty string, and a pull
  // request title is never blank, so a blank title is an unreadable one.
  for (const title of ['', '   ']) {
    const blank = collectProvisional(
      PROVISIONAL_BOUND_COMMENTS(),
      PROVISIONAL_HELPER_ON,
      { pr: { title } },
    );
    assert.equal(blank.closingSet.status, 'unavailable', JSON.stringify(title));
    assert.equal(closingSetGates(blank).length, 1);
  }
  for (const report of [clean, closing, registered, unreadable]) {
    assert.deepEqual(validate(report, readinessSchema), []);
  }
});

// An unbound read never creates the exception and never adds a block: the
// closing set is the ordinary claim's, including the `Refs`-only body that
// #5149 already accepts for any claim.
const UNBOUND_READS: Array<
  [string, ProviderComment[], Record<string, unknown>, ProvisionalPrOptions]
> = [
  ['no record', [provisionalClaimComment()], PROVISIONAL_HELPER_ON, {}],
  [
    'an untrusted record author',
    [
      provisionalClaimComment(),
      provisionalSelectedComment({ authorLogin: 'someone-else' }),
    ],
    PROVISIONAL_HELPER_ON,
    {},
  ],
  [
    'an edited record',
    [
      provisionalClaimComment(),
      provisionalSelectedComment({ lastEditedAt: '2026-05-12T10:30:00Z' }),
    ],
    PROVISIONAL_HELPER_ON,
    {},
  ],
  [
    'a head that is not the claim branch',
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { headRef: 'issue/7-another-branch' },
  ],
  ['the instructions-only profile', PROVISIONAL_BOUND_COMMENTS(), {}, {}],
  [
    'a claim id outside the record lineage',
    PROVISIONAL_BOUND_COMMENTS(),
    PROVISIONAL_HELPER_ON,
    { claimId: 'claim-someone-else' },
  ],
];

for (const [label, comments, config, pr] of UNBOUND_READS) {
  test(`collectPreMergeReadiness: ${label} never creates the closing-set exception`, () => {
    const read = collectProvisional(comments, config, { pr });
    assert.notEqual(read.provisionalRead?.status, 'bound');
    // The ordinary claim: a closing body matches the set [7] ...
    const closing = collectProvisional(comments, config, {
      pr: {
        ...pr,
        body: 'Closes #7',
        closingIssuesReferences: [{ number: 7 }],
      },
    });
    assert.deepEqual(closing.closingSet.expected, [7]);
    assert.equal(closing.closingSet.status, 'match');
    // ... a body with no mention of it still misses the reference ...
    const silent = collectProvisional(comments, config, {
      pr: { ...pr, body: 'Implements the chosen option.' },
    });
    assert.equal(silent.closingSet.status, 'mismatch');
    assert.deepEqual(silent.closingSet.missing, [7]);
    // ... the `Refs`-only split body (#5149) keeps its own result ...
    const refsOnly = collectProvisional(comments, config, { pr });
    assert.deepEqual(refsOnly.closingSet.expected, []);
    assert.equal(refsOnly.closingSet.status, 'match');
    // ... and an explicit set must still include the claimed issue.
    assert.throws(
      () =>
        collectProvisional(comments, config, {
          pr: { ...pr, closingIssues: '8,9' },
        }),
      /--closing-issues must include the claimed issue number 7/,
    );
  });
}

test('collectPreMergeReadiness: the closing-issues usage error names a stopped read that left a record behind, and a missing record adds nothing', () => {
  const stopped = [
    provisionalClaimComment(),
    provisionalSelectedComment({ authorLogin: 'someone-else' }),
  ];
  assert.throws(
    () =>
      collectProvisional(stopped, PROVISIONAL_HELPER_ON, {
        pr: { closingIssues: '8' },
      }),
    /claimed issue number 7 \(provisional read stopped: record-untrusted; a claimed source whose read binds must be left out of the set instead\)$/,
  );
  assert.throws(
    () =>
      collectProvisional([provisionalClaimComment()], PROVISIONAL_HELPER_ON, {
        pr: { closingIssues: '8' },
      }),
    /claimed issue number 7$/,
  );
});

// #4532, F3: `idd-merge-execute` evaluates the gates over the same collector
// report as F2, at the first gate and again just before the merge. These cases
// run the real collector for a bound or unbound source (the provisional
// fixtures live in this file) and put its `closingSet` and `provisionalRead`
// on a report whose every other gate is satisfied, so only the closing set
// decides the verdict.
function f3Deps(
  collectFor: (
    call: number,
    passthrough: string[],
  ) => ReturnType<typeof collectProvisional>,
) {
  const merged: string[] = [];
  let calls = 0;
  const reportFor = (call: number, passthrough: string[]) => {
    const real = collectFor(call, passthrough);
    return {
      prHeadSha: real.prHeadSha,
      reviewCurrency: { comparisonRoute: 'proceed', comparisonReason: 'match' },
      threads: { actionableCount: 0 },
      advisoryWait: { f3Outcome: 'SATISFIED' },
      ci: {
        status: 'success',
        requiredChecksPassing: true,
        noRequiredChecksConfigured: false,
        presentRunConclusion: 'all-passing',
        discardedNonPassingRequiredChecks: [],
      },
      reviewerStates: {
        requiredApprovalsSatisfied: true,
        codeownerApprovalSatisfied: true,
        codeownerSelfApproval: { status: 'not_applicable' },
      },
      claim: { matchesExpectedClaim: true, reason: 'match' },
      dispositionEvidence: { route: 'proceed', blockingCount: 0 },
      branchCurrency: {
        mergeStateStatus: 'CLEAN',
        mergeable: 'MERGEABLE',
        requiresUpToDateHead: false,
        requiresUpToDateHeadSource: 'none',
      },
      closingSet: real.closingSet,
      provisionalRead: real.provisionalRead,
    } as Record<string, unknown>;
  };
  const deps: MergeExecuteDeps = {
    collect: (passthrough) => reportFor(calls++, passthrough),
    fetchHeadSha: () => 'a'.repeat(40),
    fetchMergeState: () => ({
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    }),
    mergePr: (prNumber, headSha) => {
      merged.push(`${prNumber}:${headSha}`);
      return 'Merged PR.';
    },
    mergePrAdmin: () => {
      throw new Error('the admin merge must not run');
    },
    resolveSoloCodeownerAdminFallbackMode: () => 'hold-and-report',
    getLocalHeadState: () => ({ branch: null, headSha: null }),
    fetchHeadRefName: () => '',
  };
  return { deps, merged };
}

const F3_ARGS = [
  '--pr',
  '1',
  '--claim-issue',
  '7',
  '--claim-id',
  PROVISIONAL_CLAIM_ID,
  '--apply',
];

test('F3 merges a bound source only while the PR leaves it open', () => {
  const { deps, merged } = f3Deps(() =>
    collectProvisional(PROVISIONAL_BOUND_COMMENTS(), PROVISIONAL_HELPER_ON),
  );
  const run = runMergeExecute(F3_ARGS, deps);
  assert.deepEqual(run.verdict.blockers, []);
  assert.equal(run.verdict.merged, true);
  assert.deepEqual(merged, [`1:${'a'.repeat(40)}`]);
});

test('F3 refuses to merge a bound source that a body, a title, or a commit would close', () => {
  const closing: ProvisionalPrOptions[] = [
    { body: 'Closes #7' },
    { title: 'feat: fixes #7' },
    { commitMessages: ['feat: x\n\nResolves #7'] },
    { body: 'Refs #7', closingIssuesReferences: [{ number: 7 }] },
  ];
  for (const pr of closing) {
    const { deps, merged } = f3Deps(() =>
      collectProvisional(PROVISIONAL_BOUND_COMMENTS(), PROVISIONAL_HELPER_ON, {
        pr,
      }),
    );
    const run = runMergeExecute(F3_ARGS, deps);
    assert.equal(run.verdict.ready, false, JSON.stringify(pr));
    assert.equal(run.verdict.merged, false, JSON.stringify(pr));
    assert.deepEqual(merged, [], JSON.stringify(pr));
    assert.deepEqual(
      run.verdict.blockers.map((blocker) => blocker.gate),
      ['closing-set'],
      JSON.stringify(pr),
    );
    assert.notEqual(run.exitCode, 0);
  }
});

test('F3 revalidation catches a closing reference added after the first gate', () => {
  const { deps, merged } = f3Deps((call) =>
    collectProvisional(PROVISIONAL_BOUND_COMMENTS(), PROVISIONAL_HELPER_ON, {
      pr: call === 0 ? {} : { body: 'Closes #7' },
    }),
  );
  const run = runMergeExecute(F3_ARGS, deps);
  assert.equal(run.verdict.merged, false);
  assert.deepEqual(merged, []);
  assert.match(run.verdict.mergeResult, /re-validation found new blockers/);
  assert.deepEqual(
    run.verdict.blockers.map((blocker) => blocker.gate),
    ['closing-set'],
  );
});

test('F3 forwards --closing-issues to the collector: a set naming a bound source never merges, and one that omits it does', () => {
  const collectWithSet = (passthrough: string[]) => {
    const at = passthrough.indexOf('--closing-issues');
    return collectProvisional(
      PROVISIONAL_BOUND_COMMENTS(),
      PROVISIONAL_HELPER_ON,
      {
        pr: {
          closingIssues: at < 0 ? undefined : passthrough[at + 1],
          body: 'Closes #8\n\nCloses #9\n\nRefs #7',
          closingIssuesReferences: [{ number: 8 }, { number: 9 }],
        },
      },
    );
  };
  const refused = f3Deps((_call, passthrough) => collectWithSet(passthrough));
  assert.throws(
    () =>
      runMergeExecute([...F3_ARGS, '--closing-issues', '7,8,9'], refused.deps),
    /--closing-issues must not include the claimed issue number 7/,
  );
  assert.deepEqual(refused.merged, []);

  const accepted = f3Deps((_call, passthrough) => collectWithSet(passthrough));
  const run = runMergeExecute(
    [...F3_ARGS, '--closing-issues', '8,9'],
    accepted.deps,
  );
  assert.deepEqual(run.verdict.blockers, []);
  assert.equal(run.verdict.merged, true);
  assert.deepEqual(accepted.merged, [`1:${'a'.repeat(40)}`]);
});

test('F3 gives an unbound source no exception: a PR that never names it is refused', () => {
  const unbound: Array<[ProviderComment[], Record<string, unknown>]> = [
    [[provisionalClaimComment()], PROVISIONAL_HELPER_ON],
    [
      [
        provisionalClaimComment(),
        provisionalSelectedComment({ authorLogin: 'someone-else' }),
      ],
      PROVISIONAL_HELPER_ON,
    ],
    [PROVISIONAL_BOUND_COMMENTS(), {}],
  ];
  for (const [comments, config] of unbound) {
    const { deps, merged } = f3Deps(() =>
      collectProvisional(comments, config, {
        pr: { body: 'Implements the chosen option.' },
      }),
    );
    const run = runMergeExecute(F3_ARGS, deps);
    assert.equal(run.verdict.merged, false);
    assert.deepEqual(merged, []);
    assert.deepEqual(
      run.verdict.blockers.map((blocker) => blocker.gate),
      ['closing-set'],
    );
  }
});

test('pre-merge readiness schema accepts every provisionalRead shape', () => {
  const withRecord = [provisionalClaimComment(), provisionalSelectedComment()];
  const helperOn = { helperRuntime: { profile: 'package-manager' } };
  const reports = [
    collectProvisional(withRecord, helperOn),
    collectProvisional([provisionalClaimComment()], helperOn),
    collectProvisional(withRecord, {}),
    collectProvisional(
      [provisionalClaimComment(), provisionalSelectedComment({}, 'Another')],
      helperOn,
    ),
  ];
  assert.deepEqual(
    reports.map((report) => report.provisionalRead?.status),
    ['bound', 'stopped', 'unavailable', 'stopped'],
  );
  assert.deepEqual(reports[3]?.provisionalRead, {
    status: 'stopped',
    reason: 'replay-invalid',
    replayIssues: ['source-binding-mismatch'],
  });
  for (const report of reports) {
    assert.deepEqual(validate(report, readinessSchema), []);
  }
  const withRead = (provisionalRead: unknown) => ({
    ...reports[0],
    provisionalRead,
  });
  for (const rejected of [
    { status: 'bound' },
    { status: 'stopped', reason: 'no-such-reason' },
    // The replay codes belong to the replay-invalid stop only.
    { status: 'stopped', reason: 'record-missing', replayIssues: ['x'] },
    { status: 'stopped', reason: 'replay-invalid' },
    { status: 'unavailable', reason: 'record-missing' },
  ]) {
    assert.notDeepEqual(validate(withRead(rejected), readinessSchema), []);
  }
});

// --- kurone-kito/idd-skill#5527: the report takes the low-risk tier flag -----
//
// These cases run the real collector against the fake provider with an
// injected counting changed-file reader, so no `gh` call is made. A case that
// compares outcomes runs the same fixture through `readAdvisoryWaitState` with
// the same reader, the same `now`, and the same trusted marker logins. A parity
// fixture holds the same rows under the REST `reviews` key (the CLI's read) and
// the GraphQL `reviewsWithHeadCommitDate` key (the report's read), because the
// fake port feeds the two reads from separate fields. The port's `changedFiles`,
// `renamedFromPaths`, and head SHA match the injected record, so the second
// read of the flag agrees with the first and the parity checks are not vacuous.

const TIER_PR = 1;
const TIER_ISSUE = 7;
const TIER_HEAD = 'a'.repeat(40);
const TIER_OTHER_HEAD = 'b'.repeat(40);
const TIER_NOW = '2026-12-08T12:00:00Z';
const TIER_NOW_MS = Date.parse(TIER_NOW);
const TIER_CLAIM_ID = '2f7b8c1e-5a3d-4e6f-9b0a-1c2d3e4f5a6b';
const TIER_AGENT_ID = 'claude-tier5527';
const TIER_COPILOT_LOGIN = 'copilot-pull-request-reviewer';
const TIER_ERROR_BODY =
  'Copilot encountered an error and was unable to review this pull request. You can try again by re-requesting a review.';
const TIER_DECLINE_BODY =
  "Copilot wasn't able to review any files in this pull request. Check if the **files changed** in this pull request are included in [default exclusions](https://docs.github.com/en/copilot/reference/review-excluded-files).";
const TIER_DOCS_RECORD: ChangedFilesRecord = {
  number: TIER_PR,
  state: 'complete',
  paths: ['docs/guide.md'],
  previousPaths: [],
  headRefOid: TIER_HEAD,
};

type TierReviewsRead = ReturnType<
  ProviderPort['getChangeRequestReviewsWithHeadCommitDate']
>;

/** A reader stub that records each call and returns `record`. */
function tierReader(record: ChangedFilesRecord | null) {
  const calls: [string, string, number][] = [];
  const reader = (owner: string, repo: string, prNumber: number) => {
    calls.push([owner, repo, prNumber]);
    return record;
  };
  return { calls, reader };
}

function tierGraphqlReview(commitId: string, body: string) {
  return {
    id: `review-${commitId.slice(0, 7)}`,
    authorLogin: TIER_COPILOT_LOGIN,
    authorTypename: 'Bot',
    submittedAt: '2026-12-08T10:30:00Z',
    commitId,
    commentCount: 0,
    body,
    replyOnly: false,
    state: 'COMMENTED',
  };
}

/** A same-head request marker (`advisory-wait:`), `ageMinutes` old at `TIER_NOW`. */
function tierMarker(ageMinutes: number): ProviderComment {
  const at = new Date(TIER_NOW_MS - ageMinutes * 60_000)
    .toISOString()
    .replace('.000Z', 'Z');
  return {
    id: 501,
    body: `advisory-wait: ${TIER_AGENT_ID} ${TIER_HEAD} ${at}`,
    createdAt: at,
    updatedAt: at,
    authorLogin: HINT_VIEWER,
    lastEditedAt: null,
  };
}

interface TierFixtureOptions {
  /** Age of the same-head request marker, or `null` for none. */
  markerAgeMinutes?: number | null;
  /** Primary-bot review rows, written under both review keys. */
  reviews?: { commitId: string; body: string }[];
  /** The REST requested reviewers. */
  restRequested?: string[];
  /** The GraphQL `reviewRequests` list; `null` leaves the read at `null`. */
  graphqlRequested?: string[] | null;
  /** The port's independent changed-file lists (and its head SHA). */
  changedFiles?: string[];
  renamedFromPaths?: string[];
  headSha?: string;
}

function tierFixture(options: TierFixtureOptions = {}): FakeProviderFixture {
  const reviews = options.reviews ?? [];
  const graphqlRequested =
    options.graphqlRequested === undefined ? [] : options.graphqlRequested;
  return {
    viewerLogin: HINT_VIEWER,
    changeRequestReadinessSnapshots: {
      [TIER_PR]: {
        headSha: TIER_HEAD,
        baseRefName: 'main',
        url: 'https://github.com/o/r/pull/1',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [{ number: TIER_ISSUE }],
      },
    },
    changeRequestHeadShas: { [TIER_PR]: options.headSha ?? TIER_HEAD },
    // The advisory-wait CLI state also reads the base ref its policy is
    // loaded at (issue #5753).
    changeRequestHeadShaAndAuthor: {
      [TIER_PR]: {
        headSha: options.headSha ?? TIER_HEAD,
        authorLogin: 'author',
        baseRefName: 'main',
      },
    },
    comments: {
      [TIER_PR]:
        options.markerAgeMinutes === undefined ||
        options.markerAgeMinutes === null
          ? []
          : [tierMarker(options.markerAgeMinutes)],
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { [TIER_PR]: [] },
    reviews: {
      [TIER_PR]: reviews.map((review) => ({
        state: 'COMMENTED',
        user: { login: `${TIER_COPILOT_LOGIN}[bot]`, type: 'Bot' },
        submitted_at: '2026-12-08T10:30:00Z',
        commit_id: review.commitId,
        body: review.body,
      })),
    },
    reviewsWithHeadCommitDate: {
      [TIER_PR]: {
        reviews: reviews.map((review) =>
          tierGraphqlReview(review.commitId, review.body),
        ),
        headCommittedAt: '2026-12-08T10:00:00Z',
      },
    },
    requestedReviewerLogins: { [TIER_PR]: options.restRequested ?? [] },
    ...(graphqlRequested === null
      ? {}
      : { requestedReviewerLoginsGraphql: { [TIER_PR]: graphqlRequested } }),
    changedFiles: { [TIER_PR]: options.changedFiles ?? ['docs/guide.md'] },
    renamedFromPaths: { [TIER_PR]: options.renamedFromPaths ?? [] },
    repositoryDefaultBranch: 'main',
  };
}

/** Counts of the reads this child adds or reuses, by port method. */
interface TierReadCounts {
  graphqlRequested: number;
  reviewsWithHeadCommitDate: number;
  changedFiles: number;
  renamedFromPaths: number;
  headSha: number;
}

function tierCountedPort(port: ProviderPort): {
  port: ProviderPort;
  counts: TierReadCounts;
} {
  const counts: TierReadCounts = {
    graphqlRequested: 0,
    reviewsWithHeadCommitDate: 0,
    changedFiles: 0,
    renamedFromPaths: 0,
    headSha: 0,
  };
  return {
    counts,
    port: {
      ...port,
      getChangeRequestRequestedReviewerLoginsGraphql(number) {
        counts.graphqlRequested += 1;
        return port.getChangeRequestRequestedReviewerLoginsGraphql(number);
      },
      getChangeRequestReviewsWithHeadCommitDate(number) {
        counts.reviewsWithHeadCommitDate += 1;
        return port.getChangeRequestReviewsWithHeadCommitDate(number);
      },
      listChangeRequestChangedFiles(number) {
        counts.changedFiles += 1;
        return port.listChangeRequestChangedFiles(number);
      },
      listChangeRequestRenamedFromPaths(number) {
        counts.renamedFromPaths += 1;
        return port.listChangeRequestRenamedFromPaths(number);
      },
      getChangeRequestHeadSha(number) {
        counts.headSha += 1;
        return port.getChangeRequestHeadSha(number);
      },
    },
  };
}

/** A port whose second and later GraphQL review reads answer as `second` does. */
function tierRereadPort(
  port: ProviderPort,
  second: () => TierReviewsRead,
): ProviderPort {
  let calls = 0;
  return {
    ...port,
    getChangeRequestReviewsWithHeadCommitDate(number) {
      calls += 1;
      return calls === 1
        ? port.getChangeRequestReviewsWithHeadCommitDate(number)
        : second();
    },
  };
}

function withTierEmptyCwd<T>(run: () => T): T {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'idd-pmr-tier-'));
  process.chdir(dir);
  try {
    return run();
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The report fields these cases read. */
interface TierReport {
  advisoryWait: {
    outcome: string;
    f3Outcome: string;
    copilotPending: boolean;
    settledWindowMinutes: number;
    pendingWindowMinutes: number;
  };
  staleRequestRecovery?: { action: string; reason: string };
  blockers: { gate: string; detail?: string }[];
}

/** The pre-merge report for `port`, claim-bound, with the injected reader. */
function tierReport(
  port: ProviderPort,
  reader: ReturnType<typeof tierReader>['reader'],
  config: Record<string, unknown> = {},
): TierReport {
  return withHintEnvCleared(() =>
    collectPreMergeReadiness(
      [
        '--pr',
        String(TIER_PR),
        '--claim-issue',
        String(TIER_ISSUE),
        '--claim-id',
        TIER_CLAIM_ID,
        '--agent-id',
        TIER_AGENT_ID,
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        TIER_NOW,
      ],
      () => port,
      () => config as never,
      undefined,
      undefined,
      reader,
    ),
  ) as unknown as TierReport;
}

/** The advisory-wait CLI state for the same fixture, reader, and clock. */
function tierCliState(
  port: ProviderPort,
  reader: ReturnType<typeof tierReader>['reader'],
) {
  return withHintEnvCleared(() =>
    withTierEmptyCwd(() =>
      readAdvisoryWaitState(port, {
        prNumber: TIER_PR,
        owner: 'o',
        repo: 'r',
        trustedMarkerLogins: '',
        claimId: TIER_CLAIM_ID,
        agentId: TIER_AGENT_ID,
        now: TIER_NOW,
        clock: () => TIER_NOW_MS,
        readChangedFilesRecord: reader,
        loadTrustedConfig: () => null,
      }),
    ),
  );
}

/** The gate of each blocker in a report. */
function tierBlockerGates(report: TierReport): string[] {
  return report.blockers.map((blocker) => blocker.gate);
}

/** Report and CLI outcomes for one fixture, each with its own counting reader. */
function tierBoth(
  options: TierFixtureOptions,
  record: ChangedFilesRecord | null = TIER_DOCS_RECORD,
) {
  const reportReader = tierReader(record);
  const cliReader = tierReader(record);
  const report = tierReport(
    createFakeProviderAdapter(tierFixture(options)),
    reportReader.reader,
  );
  const cli = tierCliState(
    createFakeProviderAdapter(tierFixture(options)),
    cliReader.reader,
  );
  return { report, cli, reportReader, cliReader };
}

test('#5527 report: a settled head with no primary-bot review and no marker is SATISFIED, as in the CLI', () => {
  const { report, cli, reportReader, cliReader } = tierBoth({});
  assert.equal(report.advisoryWait.outcome, 'SATISFIED');
  assert.equal(report.advisoryWait.outcome, cli.outcome);
  assert.equal(report.advisoryWait.f3Outcome, cli.f3Outcome);
  assert.deepEqual(reportReader.calls, [['o', 'r', TIER_PR]]);
  assert.deepEqual(cliReader.calls, [['o', 'r', TIER_PR]]);
  assert.deepEqual(validate(report, readinessSchema), []);
  // Control: with the reader returning null the same head keeps the request.
  const control = tierBoth({}, null);
  assert.equal(control.report.advisoryWait.outcome, 'REQUEST_NEEDED');
  assert.equal(control.report.advisoryWait.outcome, control.cli.outcome);
});

test('#5527 report: a same-head marker younger than the settled window is WAIT, as in the CLI', () => {
  const settledWindow = tierBoth({}).report.advisoryWait.settledWindowMinutes;
  assert.equal(typeof settledWindow, 'number');
  const younger = tierBoth({ markerAgeMinutes: settledWindow - 4 });
  assert.equal(younger.report.advisoryWait.outcome, 'WAIT');
  assert.equal(younger.report.advisoryWait.outcome, younger.cli.outcome);
  assert.equal(
    younger.reportReader.calls.length,
    younger.cliReader.calls.length,
  );
  // At the window the marker settles the head with or without the flag.
  const atWindow = tierBoth({ markerAgeMinutes: settledWindow });
  assert.equal(atWindow.report.advisoryWait.outcome, 'SATISFIED');
  assert.equal(atWindow.report.advisoryWait.outcome, atWindow.cli.outcome);
});

test('#5527 report: a null GraphQL requested-reviewer read keeps REQUEST_NEEDED and never calls the reader', () => {
  const { report, cli, reportReader, cliReader } = tierBoth({
    graphqlRequested: null,
  });
  assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED');
  assert.equal(report.advisoryWait.outcome, cli.outcome);
  assert.deepEqual(reportReader.calls, []);
  assert.deepEqual(cliReader.calls, []);
});

test('#5527 report: a primary-bot review of any shape leaves the flag false and the reader uncalled, as in the CLI', () => {
  // A decline-shaped review on the head is an unreadable same-head review under
  // the #4070 rule, so its outcome is DISPOSITION_NEEDED in the report and in
  // the CLI alike (before this child too). The flag is false for it as well.
  const cases: [string, { commitId: string; body: string }, string][] = [
    [
      'an error-template review on the head',
      { commitId: TIER_HEAD, body: TIER_ERROR_BODY },
      'REQUEST_NEEDED',
    ],
    [
      'a decline-shaped review on an older commit',
      { commitId: TIER_OTHER_HEAD, body: TIER_DECLINE_BODY },
      'REQUEST_NEEDED',
    ],
    [
      'a decline-shaped review on the head',
      { commitId: TIER_HEAD, body: TIER_DECLINE_BODY },
      'DISPOSITION_NEEDED',
    ],
  ];
  for (const [name, review, expected] of cases) {
    const { report, cli, reportReader, cliReader } = tierBoth({
      reviews: [review],
    });
    assert.equal(report.advisoryWait.outcome, expected, name);
    assert.equal(report.advisoryWait.outcome, cli.outcome, name);
    assert.deepEqual(reportReader.calls, [], name);
    assert.deepEqual(cliReader.calls, [], name);
  }
});

test('#5527 report: a primary-bot review posted between the two GraphQL review reads leaves the flag false', () => {
  const reader = tierReader(TIER_DOCS_RECORD);
  const { port, counts } = tierCountedPort(
    tierRereadPort(createFakeProviderAdapter(tierFixture()), () => ({
      reviews: [tierGraphqlReview(TIER_HEAD, '<!-- ccr-overview-v2 -->')],
      headCommittedAt: '2026-12-08T10:00:00Z',
    })),
  );
  const report = tierReport(port, reader.reader);
  assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED');
  assert.equal(counts.reviewsWithHeadCommitDate, 2);
  assert.deepEqual(reader.calls, []);
});

test('#5527 report: a throwing GraphQL review re-read leaves the flag false without crashing', () => {
  const reader = tierReader(TIER_DOCS_RECORD);
  const report = tierReport(
    tierRereadPort(createFakeProviderAdapter(tierFixture()), () => {
      throw new Error('fixture: the re-read failed');
    }),
    reader.reader,
  );
  assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED');
  assert.deepEqual(reader.calls, []);
});

test('#5527 report: a null or files-unknown record keeps REQUEST_NEEDED, as in the CLI', () => {
  for (const [name, record] of [
    ['null', null],
    [
      'files-unknown',
      {
        number: TIER_PR,
        state: 'files-unknown',
        paths: [],
        previousPaths: [],
        headRefOid: null,
      } satisfies ChangedFilesRecord,
    ],
  ] as const) {
    const { report, cli, reportReader } = tierBoth({}, record);
    assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED', name);
    assert.equal(report.advisoryWait.outcome, cli.outcome, name);
    assert.equal(reportReader.calls.length, 1, name);
  }
});

test('#5589 report: files read at another head keep REQUEST_NEEDED, though both file reads agree and every head check returns the report head (A to B to A)', () => {
  // The report head is TIER_HEAD (A). The record describes B's docs-only list,
  // the fixture's independent lists agree with it, and the head read after both
  // returns A. Only the head named by the record tells the two heads apart.
  const { report, cli } = tierBoth(
    {},
    { ...TIER_DOCS_RECORD, headRefOid: TIER_OTHER_HEAD },
  );
  assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED');
  assert.equal(report.advisoryWait.outcome, cli.outcome);
  // Control: the same fixture with the record at the report head settles.
  const control = tierBoth({});
  assert.equal(control.report.advisoryWait.outcome, 'SATISFIED');
  assert.equal(control.report.advisoryWait.outcome, control.cli.outcome);
});

test('#5589 report: a record with no head, a head that is not a commit name, or a renamed file keeps REQUEST_NEEDED, as in the CLI', () => {
  const cases: [string, TierFixtureOptions, ChangedFilesRecord][] = [
    ['no head', {}, { ...TIER_DOCS_RECORD, headRefOid: null }],
    [
      'a head that is not a commit name',
      {},
      { ...TIER_DOCS_RECORD, headRefOid: 'not-a-commit' },
    ],
    [
      'a renamed file at the report head',
      { changedFiles: ['docs/new.md'], renamedFromPaths: ['docs/old.md'] },
      {
        ...TIER_DOCS_RECORD,
        paths: ['docs/new.md'],
        previousPaths: ['docs/old.md'],
      },
    ],
  ];
  for (const [name, options, record] of cases) {
    const { report, cli } = tierBoth(options, record);
    assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED', name);
    assert.equal(report.advisoryWait.outcome, cli.outcome, name);
  }
});

test('#5527 report: the independent read, the head check, and a safety path each keep the flag false, as in the CLI', () => {
  const cases: [string, TierFixtureOptions, ChangedFilesRecord][] = [
    [
      'the independent list adds a safety path',
      { changedFiles: ['docs/guide.md', 'src/a.mts'] },
      TIER_DOCS_RECORD,
    ],
    [
      'the two lists differ',
      { changedFiles: ['docs/other.md'] },
      TIER_DOCS_RECORD,
    ],
    [
      'the independent rename list adds a safety path',
      { renamedFromPaths: ['.github/workflows/ci.yml'] },
      TIER_DOCS_RECORD,
    ],
    [
      'the record lists a safety path',
      {},
      { ...TIER_DOCS_RECORD, paths: ['docs/guide.md', 'src/a.mts'] },
    ],
  ];
  for (const [name, options, record] of cases) {
    const { report, cli } = tierBoth(options, record);
    assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED', name);
    assert.equal(report.advisoryWait.outcome, cli.outcome, name);
  }
});

test('#5527 report: a moved head, a failed independent read, or a failed head read keeps the flag false without crashing', () => {
  // The collector makes its own first read of the changed files and of the
  // rename list (the claim-bound scope check), so a failing method answers its
  // first `skip` calls and throws on every later call, the flag's own read.
  const failing = (
    method:
      | 'listChangeRequestChangedFiles'
      | 'listChangeRequestRenamedFromPaths'
      | 'getChangeRequestHeadSha',
    skip: number,
  ) => {
    const base = createFakeProviderAdapter(tierFixture());
    let calls = 0;
    let threw = false;
    const port: ProviderPort = {
      ...base,
      [method]: (number: number) => {
        calls += 1;
        if (calls > skip) {
          threw = true;
          throw new Error(`fixture: ${method} failed`);
        }
        return base[method](number);
      },
    };
    return { port, threw: () => threw };
  };
  for (const [name, method, skip] of [
    ['the changed-file read', 'listChangeRequestChangedFiles', 1],
    ['the rename read', 'listChangeRequestRenamedFromPaths', 1],
    ['the head read', 'getChangeRequestHeadSha', 0],
  ] as const) {
    const { port, threw } = failing(method, skip);
    const report = tierReport(port, tierReader(TIER_DOCS_RECORD).reader);
    assert.equal(threw(), true, `${name} was not reached`);
    assert.equal(report.advisoryWait.outcome, 'REQUEST_NEEDED', name);
  }
  // A head that differs from the report's head leaves the flag false.
  const moved = tierReport(
    createFakeProviderAdapter(tierFixture({ headSha: TIER_OTHER_HEAD })),
    tierReader(TIER_DOCS_RECORD).reader,
  );
  assert.equal(moved.advisoryWait.outcome, 'REQUEST_NEEDED');
});

test('#5527 report: a GraphQL-only reviewRequests entry makes copilotPending true and blocks the advisory-wait gate', () => {
  const options: TierFixtureOptions = { graphqlRequested: ['copilot'] };
  const { report, cli, reportReader } = tierBoth(options);
  assert.equal(report.advisoryWait.copilotPending, true);
  assert.equal(report.advisoryWait.copilotPending, cli.copilotPending);
  assert.notEqual(report.advisoryWait.f3Outcome, 'SATISFIED');
  assert.equal(report.advisoryWait.f3Outcome, cli.f3Outcome);
  assert.ok(
    tierBlockerGates(report).includes('advisory-wait'),
    'expected an advisory-wait blocker',
  );
  assert.deepEqual(reportReader.calls, []);
  // A same-head marker younger than the pending window keeps the same hold.
  const pendingWindow = report.advisoryWait.pendingWindowMinutes;
  const younger = tierBoth({ ...options, markerAgeMinutes: pendingWindow - 3 });
  assert.equal(younger.report.advisoryWait.copilotPending, true);
  assert.notEqual(younger.report.advisoryWait.f3Outcome, 'SATISFIED');
  assert.equal(younger.report.advisoryWait.f3Outcome, younger.cli.f3Outcome);
});

test('#5535 report: a GraphQL-only request at or past the pending window keeps the advisory-wait gate closed', () => {
  const options: TierFixtureOptions = { graphqlRequested: ['copilot'] };
  const pendingWindow =
    tierBoth(options).report.advisoryWait.pendingWindowMinutes;
  const { report, cli } = tierBoth({
    ...options,
    markerAgeMinutes: pendingWindow,
  });
  assert.equal(report.advisoryWait.copilotPending, true);
  assert.equal(report.advisoryWait.f3Outcome, 'WAIT');
  assert.equal(report.advisoryWait.f3Outcome, cli.f3Outcome);
  // `outcome` stays SATISFIED, so E14 and F2 do not re-request this HEAD.
  assert.equal(report.advisoryWait.outcome, 'SATISFIED');
  assert.equal(report.advisoryWait.outcome, cli.outcome);
  const gate = report.blockers.find(
    (blocker) => blocker.gate === 'advisory-wait',
  );
  assert.ok(gate, 'expected an advisory-wait blocker');
  assert.match(gate.detail ?? '', /GraphQL reviewRequests/);
  assert.equal(report.staleRequestRecovery?.action, 'not-applicable');
  assert.ok(!tierBlockerGates(report).includes('stale-request-recovery'));
  // The same age with a REST-listed request keeps the settled SATISFIED result.
  const rest = tierBoth({
    restRequested: [TIER_COPILOT_LOGIN],
    markerAgeMinutes: pendingWindow,
  });
  assert.equal(rest.report.advisoryWait.f3Outcome, 'SATISFIED');
  assert.equal(rest.report.advisoryWait.f3Outcome, rest.cli.f3Outcome);
});

test('#5527 report: a pending request keeps the flag false, so f3Outcome equals the null-reader value', () => {
  for (const options of [
    { restRequested: [TIER_COPILOT_LOGIN] },
    { graphqlRequested: [TIER_COPILOT_LOGIN] },
  ] satisfies TierFixtureOptions[]) {
    const withRecord = tierBoth(options);
    const withNull = tierBoth(options, null);
    assert.equal(withRecord.report.advisoryWait.copilotPending, true);
    assert.deepEqual(withRecord.reportReader.calls, []);
    assert.equal(
      withRecord.report.advisoryWait.f3Outcome,
      withNull.report.advisoryWait.f3Outcome,
    );
    assert.equal(
      withRecord.report.advisoryWait.outcome,
      withNull.report.advisoryWait.outcome,
    );
  }
});

test('#5527 report: a non-default primary bot never calls the reader and matches the null-reader outcome', () => {
  const config = { advisoryWait: { primaryBotLogin: 'coderabbitai' } };
  const reader = tierReader(TIER_DOCS_RECORD);
  const report = tierReport(
    createFakeProviderAdapter(tierFixture()),
    reader.reader,
    config,
  );
  const control = tierReport(
    createFakeProviderAdapter(tierFixture()),
    tierReader(null).reader,
    config,
  );
  assert.deepEqual(reader.calls, []);
  assert.equal(report.advisoryWait.outcome, control.advisoryWait.outcome);
  // Control: under the default bot the same head settles and reads the files.
  const defaultBot = tierBoth({});
  assert.equal(defaultBot.report.advisoryWait.outcome, 'SATISFIED');
  assert.equal(defaultBot.reportReader.calls.length, 1);
});

test('#5527 report: a claim-bound settled head with an aged request marker is not-applicable, not attempt', () => {
  const settledWindow = tierBoth({}).report.advisoryWait.settledWindowMinutes;
  const options: TierFixtureOptions = { markerAgeMinutes: settledWindow + 5 };
  const flagged = tierBoth(options);
  assert.deepEqual(flagged.report.staleRequestRecovery, {
    action: 'not-applicable',
    reason: 'low-risk-tier-head',
  });
  assert.deepEqual(flagged.report.staleRequestRecovery, {
    action: flagged.cli.staleRequestRecovery?.action,
    reason: flagged.cli.staleRequestRecovery?.reason,
  });
  assert.ok(
    !tierBlockerGates(flagged.report).includes('stale-request-recovery'),
    'a settled head needs no stale-request recovery',
  );
  assert.deepEqual(validate(flagged.report, readinessSchema), []);
  const unflagged = tierBoth(options, null);
  assert.deepEqual(unflagged.report.staleRequestRecovery, {
    action: 'attempt',
    reason: 'non-pending-recovery-attempt-eligible',
  });
  assert.ok(
    tierBlockerGates(unflagged.report).includes('stale-request-recovery'),
    'expected a stale-request-recovery blocker without the flag',
  );
});

test('#5527 report: the new reads happen only where the flag gate and the GraphQL gate allow them', () => {
  const run = (
    options: TierFixtureOptions,
    record: ChangedFilesRecord = TIER_DOCS_RECORD,
  ) => {
    const { port, counts } = tierCountedPort(
      createFakeProviderAdapter(tierFixture(options)),
    );
    tierReport(port, tierReader(record).reader);
    return counts;
  };
  // The first changed-file read and the first review read are the collector's own.
  const settled = run({});
  const gateFails = run({ graphqlRequested: null });
  assert.equal(settled.graphqlRequested, 1);
  assert.equal(
    settled.reviewsWithHeadCommitDate,
    gateFails.reviewsWithHeadCommitDate + 1,
  );
  assert.equal(settled.changedFiles, gateFails.changedFiles + 1);
  assert.equal(settled.renamedFromPaths, gateFails.renamedFromPaths + 1);
  assert.equal(settled.headSha, gateFails.headSha + 1);
  // A first record that is not low risk passes the flag gate, so the re-read
  // happens, but item 3d's low-risk gate skips the three independent reads.
  const notLowRisk = run(
    {},
    { ...TIER_DOCS_RECORD, paths: ['docs/guide.md', 'src/a.mts'] },
  );
  assert.equal(
    notLowRisk.reviewsWithHeadCommitDate,
    gateFails.reviewsWithHeadCommitDate + 1,
  );
  assert.equal(notLowRisk.changedFiles, gateFails.changedFiles);
  assert.equal(notLowRisk.renamedFromPaths, gateFails.renamedFromPaths);
  assert.equal(notLowRisk.headSha, gateFails.headSha);
  // A REST-pending request skips the GraphQL call and the flag block.
  const restPending = run({ restRequested: [TIER_COPILOT_LOGIN] });
  assert.equal(restPending.graphqlRequested, 0);
  assert.equal(
    restPending.reviewsWithHeadCommitDate,
    gateFails.reviewsWithHeadCommitDate,
  );
  // A primary-bot review on the first read skips the re-read.
  const reviewed = run({
    reviews: [{ commitId: TIER_OTHER_HEAD, body: '<!-- ccr-overview-v2 -->' }],
  });
  assert.equal(
    reviewed.reviewsWithHeadCommitDate,
    gateFails.reviewsWithHeadCommitDate,
  );
});

// #6111: E2's review-baseline for the PR head gates F2 and F3 through the shared
// reducer. The baseline is opt-in at the builder, is read with the same trust
// and claim rules as the watermark, and has its own blocker after review-currency.
const BASELINE_HEAD = 'c'.repeat(40);
const BASELINE_OLD_HEAD = 'd'.repeat(40);
const BASELINE_CLAIM = 'claim-6111';
const BASELINE_OPTIONS = {
  now: '2026-08-02T00:05:00Z',
  trustedMarkerLogins: ['kurone-kito'],
  expectedClaimId: BASELINE_CLAIM,
  requireReviewBaseline: true,
};

function baselineComment(
  sha: string,
  options: {
    claim?: string;
    author?: string;
    createdAt?: string;
    lastEditedAt?: string | null;
  } = {},
) {
  return {
    author: { login: options.author ?? 'kurone-kito' },
    body: `<!-- review-baseline: claude-e2 ${options.claim ?? BASELINE_CLAIM} ${sha} -->`,
    createdAt: options.createdAt ?? '2026-08-02T00:00:00Z',
    lastEditedAt:
      options.lastEditedAt === undefined ? null : options.lastEditedAt,
  };
}

function baselineOf(summary: Record<string, unknown>) {
  return summary.reviewBaseline as Record<string, unknown> | undefined;
}

function blockerGates(summary: Record<string, unknown>): string[] {
  return (summary.blockers as Array<{ gate: string }>).map((b) => b.gate);
}

test('review-baseline: current, stale, and missing follow the head SHA, not the comment order (#6111)', () => {
  const run = (comments: ReturnType<typeof baselineComment>[]) =>
    baselineOf(
      buildPreMergeReadinessSummary(
        { prHeadSha: BASELINE_HEAD, comments },
        BASELINE_OPTIONS,
      ),
    );
  assert.deepEqual(run([baselineComment(BASELINE_HEAD)]), {
    status: 'current',
    recordedHeadSha: BASELINE_HEAD,
  });
  assert.deepEqual(run([baselineComment(BASELINE_OLD_HEAD)]), {
    status: 'stale',
    recordedHeadSha: BASELINE_OLD_HEAD,
  });
  assert.deepEqual(run([]), { status: 'missing', recordedHeadSha: null });
  // An older baseline for the head still counts when a newer one names another head.
  assert.deepEqual(
    run([
      baselineComment(BASELINE_HEAD, { createdAt: '2026-08-02T00:01:00Z' }),
      baselineComment(BASELINE_OLD_HEAD, { createdAt: '2026-08-02T00:03:00Z' }),
    ]),
    { status: 'current', recordedHeadSha: BASELINE_HEAD },
  );
  // The resolver reads the same comments directly and fails closed with no claim id.
  assert.deepEqual(
    resolveReviewBaselineStatus(
      [baselineComment(BASELINE_HEAD)],
      BASELINE_HEAD,
      {
        expectedClaimId: '',
        isTrustedAuthor: () => true,
      },
    ),
    { status: 'missing', recordedHeadSha: null },
  );
});

test('review-baseline: an untrusted, edited, or other-claim baseline is ignored, and removing only its defect makes it current (#6111)', () => {
  const run = (comment: ReturnType<typeof baselineComment>) =>
    baselineOf(
      buildPreMergeReadinessSummary(
        { prHeadSha: BASELINE_HEAD, comments: [comment] },
        BASELINE_OPTIONS,
      ),
    );
  const missing = { status: 'missing', recordedHeadSha: null };
  assert.deepEqual(
    run(baselineComment(BASELINE_HEAD, { author: 'stranger' })),
    missing,
  );
  assert.deepEqual(
    run(
      baselineComment(BASELINE_HEAD, {
        lastEditedAt: '2026-08-02T00:02:00Z',
      }),
    ),
    missing,
  );
  assert.deepEqual(
    run(baselineComment(BASELINE_HEAD, { claim: 'claim-other' })),
    missing,
  );
  // Control: each negative above differs from this comment in its one defect only.
  assert.deepEqual(run(baselineComment(BASELINE_HEAD)), {
    status: 'current',
    recordedHeadSha: BASELINE_HEAD,
  });
});

test('review-baseline: no field and no blocker without the option or for an empty or none claim id (#6111)', () => {
  for (const options of [
    { ...BASELINE_OPTIONS, requireReviewBaseline: undefined },
    { ...BASELINE_OPTIONS, expectedClaimId: 'none' },
    { ...BASELINE_OPTIONS, expectedClaimId: '' },
  ]) {
    const summary = buildPreMergeReadinessSummary(
      { prHeadSha: BASELINE_HEAD, comments: [] },
      options,
    );
    assert.equal('reviewBaseline' in summary, false);
    assert.equal(blockerGates(summary).includes('review-baseline'), false);
  }
});

test('review-baseline: the blocker sits between review-currency and unresolved-threads, names the E2 route, and null or malformed reads as not current (#6111)', () => {
  const report = (reviewBaseline: unknown): Record<string, unknown> => ({
    prHeadSha: BASELINE_HEAD,
    reviewCurrency: {
      comparisonRoute: 'return-to-e1',
      comparisonReason: 'missing-watermark',
    },
    threads: { actionableCount: 1 },
    reviewBaseline,
  });
  const blockers = computePreMergeReadinessBlockers(
    report({ status: 'missing', recordedHeadSha: null }),
  );
  const gates = blockers.map((blocker) => blocker.gate);
  const at = gates.indexOf('review-baseline');
  assert.ok(at >= 0);
  assert.ok(gates.indexOf('review-currency') >= 0);
  assert.equal(at, gates.indexOf('review-currency') + 1);
  assert.equal(gates[at + 1], 'unresolved-threads');
  const blocker = blockers[at];
  for (const text of [blocker.detail, String(blocker.hint ?? '')]) {
    assert.match(text, /E2/);
    assert.match(text, /--type baseline/);
    assert.match(text, /rerun/);
  }
  const hasGate = (value: unknown) =>
    computePreMergeReadinessBlockers(report(value)).some(
      (entry) => entry.gate === 'review-baseline',
    );
  assert.equal(
    hasGate({ status: 'current', recordedHeadSha: BASELINE_HEAD }),
    false,
  );
  assert.equal(hasGate(null), true);
  assert.equal(hasGate('malformed'), true);
  assert.equal(hasGate({ status: 'current-ish' }), true);
});

test('review-baseline: a watermark refreshed at the same head keeps the baseline current, and a later trusted baseline leaves reviewCurrency unchanged (#6111)', () => {
  const fixture = readJson('fixtures/pre-merge-readiness/clean.json');
  const head = String(fixture.input.prHeadSha);
  const options = { ...fixture.options, requireReviewBaseline: true };
  const watermark = fixture.input.comments[0];
  const refreshed = {
    ...watermark,
    createdAt: '2026-05-12T00:01:00Z',
  };
  // The baseline at the head is minimized. The pre-merge path does not read
  // isMinimized, so the minimized baseline still counts.
  const withBaseline = {
    ...fixture.input,
    comments: [
      ...fixture.input.comments,
      {
        ...baselineComment(head, {
          claim: fixture.options.expectedClaimId,
          createdAt: '2026-05-12T00:00:30Z',
        }),
        isMinimized: true,
      },
      refreshed,
    ],
  };
  const summary = buildPreMergeReadinessSummary(withBaseline, options);
  assert.deepEqual(baselineOf(summary), {
    status: 'current',
    recordedHeadSha: head,
  });

  // A trusted baseline posted after the watermark does not change reviewCurrency.
  const without = buildPreMergeReadinessSummary(fixture.input, fixture.options);
  const after = buildPreMergeReadinessSummary(
    {
      ...fixture.input,
      comments: [
        ...fixture.input.comments,
        baselineComment(head, {
          claim: fixture.options.expectedClaimId,
          createdAt: '2026-05-12T00:02:00Z',
        }),
      ],
    },
    options,
  );
  assert.deepEqual(after.reviewCurrency, without.reviewCurrency);
});

test('review-baseline: a claim-bound collector run reports the blocker, and a claimless run has neither field nor blocker (#6111)', () => {
  const collect = (comments: ProviderComment[], claimArgs: string[]) =>
    withHintEnvCleared(() =>
      collectPreMergeReadiness(
        [
          '--pr',
          '1',
          ...claimArgs,
          '--owner',
          'o',
          '--repo',
          'r',
          '--now',
          '2026-10-13T11:00:00Z',
        ],
        () => hintCollectorPort(comments),
        () => ({}),
      ),
    );
  const claimBound = ['--claim-issue', '7', '--claim-id', HINT_CLAIM_ID];

  // A trusted watermark for the same claim and head, with no baseline.
  const watermark = hintCollectorComment(
    200,
    HINT_VIEWER,
    `<!-- review-watermark: claude-e2 ${HINT_CLAIM_ID} ${HINT_HEAD} none 0 none -->`,
    '2026-10-13T10:20:00Z',
  );
  const missing = collect([watermark], claimBound);
  assert.notEqual(
    (missing.reviewCurrency as Record<string, unknown>).comparisonReason,
    'missing-watermark',
  );
  assert.deepEqual(missing.reviewBaseline, {
    status: 'missing',
    recordedHeadSha: null,
  });
  assert.ok(blockerGates(missing).includes('review-baseline'));
  assert.deepEqual(validate(missing, readinessSchema), []);

  const current = collect(
    [
      watermark,
      hintCollectorComment(
        201,
        HINT_VIEWER,
        `<!-- review-baseline: claude-e2 ${HINT_CLAIM_ID} ${HINT_HEAD} -->`,
        '2026-10-13T10:30:00Z',
      ),
    ],
    claimBound,
  );
  assert.deepEqual(current.reviewBaseline, {
    status: 'current',
    recordedHeadSha: HINT_HEAD,
  });
  assert.equal(blockerGates(current).includes('review-baseline'), false);

  // --claimless accepts only a PR with no closing reference.
  const claimless = withHintEnvCleared(() =>
    collectPreMergeReadiness(
      [
        '--pr',
        '1',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-10-13T11:00:00Z',
      ],
      () => hintClaimlessCollectorPort([watermark]),
      () => ({}),
    ),
  );
  assert.equal('reviewBaseline' in claimless, false);
  assert.equal(blockerGates(claimless).includes('review-baseline'), false);
});

test('review-baseline: F3 refuses a missing baseline and merges the same run once the baseline is current (#6111)', () => {
  const wrapped = (status: Record<string, unknown>) => {
    const { deps, merged } = f3Deps(() =>
      collectProvisional(PROVISIONAL_BOUND_COMMENTS(), PROVISIONAL_HELPER_ON),
    );
    const collectReal = deps.collect;
    deps.collect = (passthrough) => ({
      ...collectReal(passthrough),
      reviewBaseline: status,
    });
    return { deps, merged };
  };

  const missing = wrapped({ status: 'missing', recordedHeadSha: null });
  const refused = runMergeExecute(F3_ARGS, missing.deps);
  assert.equal(refused.verdict.merged, false);
  assert.deepEqual(missing.merged, []);
  assert.ok(
    refused.verdict.blockers.some(
      (blocker) => blocker.gate === 'review-baseline',
    ),
  );

  const current = wrapped({
    status: 'current',
    recordedHeadSha: 'a'.repeat(40),
  });
  const run = runMergeExecute(F3_ARGS, current.deps);
  assert.deepEqual(run.verdict.blockers, []);
  assert.equal(run.verdict.merged, true);
});

test('review-baseline: a baseline with appended prose or leading whitespace is not current, and the reducer needs the recorded SHA to match the head (#6111)', () => {
  const trusted = {
    expectedClaimId: BASELINE_CLAIM,
    isTrustedAuthor: () => true,
  };
  const token = baselineComment(BASELINE_HEAD).body;
  const resolve = (body: string) =>
    resolveReviewBaselineStatus(
      [{ ...baselineComment(BASELINE_HEAD), body }],
      BASELINE_HEAD,
      trusted,
    );
  // Control: the canonical body, with and without its one italic note.
  assert.deepEqual(resolve(token), {
    status: 'current',
    recordedHeadSha: BASELINE_HEAD,
  });
  assert.deepEqual(
    resolve(
      `${token}\n\n_claude-e2: critique baseline — IDD automation marker. Do not edit._`,
    ),
    { status: 'current', recordedHeadSha: BASELINE_HEAD },
  );
  // Appended prose, and leading whitespace, are not the canonical body.
  assert.deepEqual(resolve(`${token}\n\nappended prose`), {
    status: 'missing',
    recordedHeadSha: null,
  });
  assert.deepEqual(resolve(` ${token}`), {
    status: 'missing',
    recordedHeadSha: null,
  });
  // The reducer reads `current` only when the recorded SHA is the bound head.
  const gatesFor = (reviewBaseline: unknown) =>
    computePreMergeReadinessBlockers({
      prHeadSha: BASELINE_HEAD,
      reviewBaseline,
    }).map((blocker) => blocker.gate);
  assert.ok(
    gatesFor({ status: 'current', recordedHeadSha: BASELINE_HEAD }).indexOf(
      'review-baseline',
    ) < 0,
  );
  assert.ok(
    gatesFor({ status: 'current', recordedHeadSha: null }).indexOf(
      'review-baseline',
    ) >= 0,
  );
  assert.ok(
    gatesFor({ status: 'current', recordedHeadSha: BASELINE_OLD_HEAD }).indexOf(
      'review-baseline',
    ) >= 0,
  );
});

test('review-baseline: stale reports the newest other-head baseline by createdAt, whatever the comment order (#6111)', () => {
  const older = baselineComment(BASELINE_OLD_HEAD, {
    createdAt: '2026-08-02T00:01:00Z',
  });
  const newer = baselineComment('e'.repeat(40), {
    createdAt: '2026-08-02T00:04:00Z',
  });
  const unparseable = baselineComment('f'.repeat(40), {
    createdAt: 'not-a-time',
  });
  const trusted = {
    expectedClaimId: BASELINE_CLAIM,
    isTrustedAuthor: () => true,
  };
  // A lone baseline with an unparseable createdAt is skipped, so it reads as missing.
  assert.deepEqual(
    resolveReviewBaselineStatus([unparseable], BASELINE_HEAD, trusted),
    { status: 'missing', recordedHeadSha: null },
  );
  for (const comments of [
    [older, newer, unparseable],
    [newer, unparseable, older],
  ]) {
    assert.deepEqual(
      resolveReviewBaselineStatus(comments, BASELINE_HEAD, trusted),
      { status: 'stale', recordedHeadSha: 'e'.repeat(40) },
    );
  }
});
