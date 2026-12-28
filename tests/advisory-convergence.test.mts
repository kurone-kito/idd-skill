import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN,
  ADVISORY_CONVERGENCE_WORKFLOW_PATH,
  type AdvisoryConvergenceDeps,
  type AdvisoryConvergenceInputs,
  type AdvisoryConvergenceOptions,
  type AdvisoryConvergenceVerdict,
  classifyClaimCandidateAmbiguity,
  classifyCopilotAuthoredThreadIds,
  classifyPendingReviewWatch,
  collectAssertNextActions,
  computeAdvisoryConvergenceVerdict,
  createCopilotRequestCoverage,
  createPendingReviewWatch,
  DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS,
  DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
  formatAssertNextActions,
  hasTrustedClaimMarkerHistory,
  hasTrustedHeadApproval,
  isSoleCopilotNotReviewedYetReason,
  isSoleStaleHeadCopilotReviewReason,
  parseArgs,
  pendingReviewFingerprint,
  pickResolvingClaimEvents,
  readCopilotReviewPollPolicy,
  resolveClaimEvidence,
  resolveSelfReferentialDecisionRuleFiles,
  resolveSelfReferentialTriggerFiles,
  retryTransientGhFailure,
  reviewPolicyNotApplicableReason,
  runAdvisoryConvergence,
  runAdvisoryConvergenceWithPoll,
  SAME_HEAD_REROLL_INELIGIBLE_REASON,
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
  SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES,
  SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES,
  SELF_REFERENTIAL_WAIVER_TRIGGER_FILES,
  verifySelfReferentialBootstrapWaiverRun,
  viewerProbeGhOptions,
  watchPendingReviewFromGitHub,
  writeAdvisoryConvergenceCliOutput,
} from '../src/scripts/advisory-convergence.mts';
import {
  digestExternalCheckWaiverMarkerBody,
  NOW_FLAG_USAGE_MESSAGE,
  renderAdvisoryWaitRecoveryMarker,
  renderExternalCheckWaiverComment,
  renderReviewReplyStamp,
} from '../src/scripts/marker-helpers.mts';
import { normalizePolicyConfig } from '../src/scripts/policy-helpers.mts';
import {
  buildAdvisoryWaitSummary,
  type ExternalCheckWaiverAuthorityLookup,
  evaluateAdvisoryWaitF3Outcome,
  evaluateAdvisoryWaitOutcome,
  LIVE_STATUS_DIGEST_MARKER,
  summarizeClaimValidation,
  summarizeDispositionEvidenceForGate,
} from '../src/scripts/protocol-helpers.mts';
import { loadJson, validate } from '../src/scripts/validate-schemas.mts';
import { spawnHelperBinWithEnvelope, stubExecutable } from './test-utils.mts';

const SCHEMA = loadJson('schemas/advisory-convergence.schema.json');

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_SHA = '2222222222222222222222222222222222222222';
const NOW = '2026-07-11T12:00:00Z';
const RECENT = '2026-07-11T10:00:00Z';
const OLD = '2026-06-01T00:00:00Z'; // >24h before NOW -- deadline passed
const TRUSTED = 'kurone-kito';
const COPILOT_LOGIN = 'copilot-pull-request-reviewer';
const CLAIM_ID = 'claim-abc123';
const AGENT_ID = 'claude-test';
// A repo that has opted this gate into the waiver escape hatch: `mode`
// alone (set per-test via `waiverMode`) is not sufficient -- the check
// must also be registered here, matching the two-dimensional
// `ciGate.externalCheckWaivers` / `ciGate.externalChecks.waivable`
// contract every other F2/F3 waiver already follows.
const ADVISORY_CONVERGENCE_WAIVABLE = [
  { selector: 'idd-advisory-convergence', matchMode: 'exact' },
];

function baseInputs(
  overrides: Partial<AdvisoryConvergenceInputs> = {},
): AdvisoryConvergenceInputs {
  const claimEvents = (overrides.claimEvents ?? []).map((event) =>
    'lastEditedAt' in event || 'last_edited_at' in event
      ? event
      : { ...event, lastEditedAt: null },
  );
  return {
    prNumber: 1234,
    prHeadSha: HEAD,
    reviews: [],
    threads: [],
    comments: [],
    claimMarkerHistoryPresent: false,
    claimCandidateAmbiguous: false,
    ...overrides,
    claimEvents,
  };
}

function baseOptions(
  overrides: Partial<AdvisoryConvergenceOptions> = {},
): AdvisoryConvergenceOptions {
  return {
    now: NOW,
    primaryBotLogin: 'copilot',
    trustedMarkerLogins: [TRUSTED],
    advisoryBotLogins: [],
    prAuthorLogin: '',
    headCommittedAt: RECENT,
    headObservedAt: RECENT,
    deadlineMinutes: 1440,
    waiverMode: 'disabled',
    waiverMaxValidity: 'PT24H',
    waiverCheckSelector: 'idd-advisory-convergence',
    // kurone-kito/idd-skill#3250: the consume-time authority check always
    // runs (resolving an empty policy to the schema default
    // `owners-and-maintainers-only`); every waiver fixture in this test
    // file is authored by TRUSTED, so an authorized resolver keeps these
    // tests exercising the SAME dimensions they did before this check
    // existed. A test that specifically exercises the new bucket overrides
    // this via `overrides`.
    resolveWaiverAuthority: () => ({
      outcome: 'found' as const,
      roleName: 'admin',
    }),
    ...overrides,
  };
}

// kurone-kito/idd-skill#3258: a recognized, clean `ccr-overview-v2` body
// with no "Previously missed" section -- the default body every
// `copilotReview()` call below now carries unless it explicitly overrides
// `body`. Before #3258, an omitted body classified as `unrecognized`,
// which the fail-closed rule this issue adds would now block; giving the
// vast majority of existing fixtures (which only care about `itemCount`/
// threads/claim/waiver evidence, not body-shape parsing) a minimal
// recognized shape keeps them testing what they always tested. Tests that
// specifically exercise body-shape parsing pass an explicit `body:`
// override, which wins (spread after this default).
const MINIMAL_V2_REVIEW_BODY =
  '<!-- ccr-overview-v2 -->\n\n## Copilot review overview\n\n**Findings:** None\n';

function copilotReview(overrides: Record<string, unknown> = {}) {
  return {
    author: { login: COPILOT_LOGIN },
    submittedAt: RECENT,
    commitId: HEAD,
    itemCount: 0,
    body: MINIMAL_V2_REVIEW_BODY,
    ...overrides,
  };
}

function claimComment(claimId: string = CLAIM_ID) {
  return {
    author: { login: TRUSTED },
    body: `<!-- claimed-by: ${AGENT_ID} ${claimId} supersedes: none ${OLD} branch: issue/1234-test -->\n\n_${AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
    createdAt: OLD,
    lastEditedAt: null,
  };
}

function assertValidVerdict(verdict: unknown): void {
  assert.deepEqual(validate(verdict, SCHEMA), []);
}

// --- 1. converged --------------------------------------------------------

test('converged: clean primary-bot review on HEAD, no blocking threads', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

// --- 2. zero-review-but-open-thread ---------------------------------------

test('zero-review-but-open-thread: clean HEAD review but an older bot thread is still open', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRT_1',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.threads.blockingCount, 1);
  assert.deepEqual(verdict.threads.blockingIds, ['PRT_1']);
  assert.equal(verdict.threads.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.ready, false);
});

// --- 3. non-zero-review ----------------------------------------------------

test('non-zero-review: latest bot review on HEAD carries actionable items', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.itemCount, 2);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.match(verdict.reasons.join('\n'), /2 actionable item/);
});

// --- 4. HEAD-not-yet-reviewed (pending) -------------------------------------

test('pending: the primary bot has not reviewed this pull request yet', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.review.found, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('pending: the latest bot review targets an older commit than current HEAD', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.review.found, true);
  assert.equal(verdict.review.matchesHead, false);
  assert.equal(verdict.converged, false);
});

test('idd-claimed scope: matching linked-claim branch keeps the gate applicable', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [claimComment()],
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'applicable',
    reason: 'idd-claimed-branch-matched',
  });
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('idd-claimed scope: a branch mismatch against an active trusted claim makes the gate indeterminate, not not_applicable (#1686 path 3)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [claimComment()],
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-different',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'indeterminate',
    reason: 'idd-claimed-branch-mismatch',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  // Indeterminate must never let `ready` become true through the ordinary
  // convergence path -- only a maintainer waiver (tested separately below)
  // can clear it, unlike the pre-#1686 not_applicable behavior this test
  // used to assert (`ready: true` unconditionally).
  assert.equal(verdict.ready, false);
  assert.match(
    verdict.reasons.join('\n'),
    /applicability is indeterminate \(idd-claimed-branch-mismatch\)/,
  );
});

test('idd-claimed scope: an indeterminate branch mismatch still falls through the existing maintainer-waiver escape hatch (#1686)', () => {
  // The active claim here has a real, non-empty claimId, so a waiver CAN
  // bind to it -- unlike paths 2/4 below, where `activeClaimId` stays ''
  // and `summarizeExternalCheckWaivers` fails closed on an unbound waiver.
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'confirmed benign branch-name mismatch (#1686)',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-different',
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'indeterminate');
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('idd-claimed scope: multiple resolving claim candidates make the gate indeterminate, not not_applicable (#1686 path 2)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      // Disambiguation already failed closed to [] upstream (mirrors
      // `pickResolvingClaimEvents`'s own contract) -- `claimCandidateAmbiguous`
      // is the separate signal that tells this apart from "no claim at all".
      claimEvents: [],
      claimCandidateAmbiguous: true,
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'indeterminate',
    reason: 'idd-claimed-multiple-resolving-claim-candidates',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  // No activeClaimId exists to bind a waiver to -- summarizeExternalCheckWaivers
  // fails closed on an unbound waiver, so this path is not waivable in practice
  // even with waiverMode: 'maintainer-authorized' (unlike the branch-mismatch
  // path above, which has a real activeClaimId).
});

test('idd-claimed scope: a stale trusted claim (claim-marker history present, no currently active claim) yields a failing outcome, not not_applicable (#1686 path 4)', () => {
  // `resolveActiveClaim` (protocol-helpers.mts) has no `now` and never
  // expires a claim by elapsed time alone; staleness there only matters when
  // a LATER event attempts to supersede the active claim. So the concrete
  // way `activeClaimPresent` becomes false while claim history genuinely
  // exists is an explicit release, not a bare age check -- this fixture
  // demonstrates that shape (a stale, well-past-staleAge claimed-by marker,
  // explicitly released) rather than asserting on elapsed time. See
  // `hasTrustedClaimMarkerHistory`'s doc comment for the full finding.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [],
      claimMarkerHistoryPresent: true,
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'indeterminate',
    reason: 'idd-claimed-claim-history-without-active-claim',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

// --- claim-evidence runtime validation (#1821) ------------------------------
// `claimMarkerHistoryPresent` / `claimCandidateAmbiguous` are required
// `boolean` fields at the TS level (#1814), but that guard is erased at
// emit -- an untyped caller of the exported `.mjs` can still pass
// `undefined` or a non-boolean value through. These cases pin the runtime
// rejection this issue adds, so it cannot silently regress back to the old
// `=== true` coercion. `as never` bypasses the TS type that already
// forbids constructing these bad inputs directly.

test('computeAdvisoryConvergenceVerdict: rejects a non-boolean claimMarkerHistoryPresent instead of coercing it to false', () => {
  assert.throws(
    () =>
      computeAdvisoryConvergenceVerdict(
        baseInputs({ claimMarkerHistoryPresent: undefined as never }),
        baseOptions(),
      ),
    { message: 'claimMarkerHistoryPresent must be a boolean' },
  );
  assert.throws(
    () =>
      computeAdvisoryConvergenceVerdict(
        baseInputs({ claimMarkerHistoryPresent: 'true' as never }),
        baseOptions(),
      ),
    { message: 'claimMarkerHistoryPresent must be a boolean' },
  );
});

test('computeAdvisoryConvergenceVerdict: rejects a non-boolean claimCandidateAmbiguous instead of coercing it to false', () => {
  assert.throws(
    () =>
      computeAdvisoryConvergenceVerdict(
        baseInputs({ claimCandidateAmbiguous: undefined as never }),
        baseOptions(),
      ),
    { message: 'claimCandidateAmbiguous must be a boolean' },
  );
  assert.throws(
    () =>
      computeAdvisoryConvergenceVerdict(
        baseInputs({ claimCandidateAmbiguous: 1 as never }),
        baseOptions(),
      ),
    { message: 'claimCandidateAmbiguous must be a boolean' },
  );
});

test('idd-claimed scope: a PR without a verified linked claim is not applicable', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'feature/no-claim',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'not_applicable',
    reason: 'idd-claimed-no-verified-linked-issue-claim',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

// --- exemptBotAuthoredPrs (#1906) -------------------------------------------

test('exemptBotAuthoredPrs: all-prs scope, flag on, Bot-typed author, no claim history -> not_applicable', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      claimEvents: [],
      prAuthorIsBot: true,
    }),
    baseOptions({ exemptBotAuthoredPrs: true }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'not_applicable',
    reason: 'bot-authored-no-claim-history',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
  // Bonus: the existing `scopeNotApplicable`-gated `ineligibleReasons`
  // computation is scope-generic (reads `applicability.status`, not
  // `convergenceScope`), so it already covers this new `all-prs` cause
  // with no code change of its own -- confirm that holds.
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.SCOPE_NOT_APPLICABLE,
  ]);
});

test('exemptBotAuthoredPrs: all-prs scope, flag on, Bot-typed author WITH claim history -> unchanged applicable/all-prs', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [],
      claimMarkerHistoryPresent: true,
      prAuthorIsBot: true,
    }),
    baseOptions({ exemptBotAuthoredPrs: true }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
});

test('exemptBotAuthoredPrs: all-prs scope, flag on, human-authored PR -> unchanged applicable/all-prs', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()], claimEvents: [] }),
    baseOptions({ exemptBotAuthoredPrs: true }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
});

test('exemptBotAuthoredPrs: idd-claimed scope never changes output, even for a Bot author with no claim history (#1906 AC)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [], prAuthorIsBot: true }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'feature/no-claim',
      exemptBotAuthoredPrs: true,
    }),
  );
  assertValidVerdict(verdict);
  // Same token as the pre-existing idd-claimed test above -- NOT the new
  // `bot-authored-no-claim-history` reason. This is the one a careless
  // implementation (hoisting the bot check above the scope ternary)
  // would silently break.
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'not_applicable',
    reason: 'idd-claimed-no-verified-linked-issue-claim',
  });
  assert.equal(verdict.ready, true);
});

test('exemptBotAuthoredPrs: flag unset (default false) -> unchanged applicable/all-prs even for a Bot author with no claim history', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [],
      prAuthorIsBot: true,
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
});

// --- reviewPolicy applicability (#2137) -------------------------------------

test('reviewPolicyNotApplicableReason: exact human-required / no-advisory / quiet-window only', () => {
  assert.equal(
    reviewPolicyNotApplicableReason('human-required'),
    'review-policy-human-required',
  );
  assert.equal(
    reviewPolicyNotApplicableReason('no-advisory'),
    'review-policy-no-advisory',
  );
  assert.equal(
    reviewPolicyNotApplicableReason('quiet-window'),
    'review-policy-quiet-window',
  );
  assert.equal(reviewPolicyNotApplicableReason('copilot-advisory'), null);
  assert.equal(reviewPolicyNotApplicableReason('external-bot'), null);
  assert.equal(reviewPolicyNotApplicableReason(undefined), null);
  assert.equal(reviewPolicyNotApplicableReason(''), null);
  assert.equal(reviewPolicyNotApplicableReason('HUMAN-REQUIRED'), null);
  assert.equal(reviewPolicyNotApplicableReason('not-a-real-policy'), null);
});

test('reviewPolicyNotApplicableReason: quiet-window maps to its own reason and copilot-advisory stays null', () => {
  assert.equal(
    reviewPolicyNotApplicableReason('quiet-window'),
    'review-policy-quiet-window',
  );
  assert.equal(reviewPolicyNotApplicableReason('copilot-advisory'), null);
});

test('reviewPolicy human-required: no Copilot review is not_applicable and ready, not fake-converged', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({ reviewPolicy: 'human-required' }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'not_applicable',
    reason: 'review-policy-human-required',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('reviewPolicy no-advisory: no Copilot review is not_applicable and ready, not fake-converged', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({ reviewPolicy: 'no-advisory' }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'not_applicable',
    reason: 'review-policy-no-advisory',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('reviewPolicy quiet-window: no Copilot review is not_applicable and ready, not fake-converged', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({ reviewPolicy: 'quiet-window' }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'not_applicable',
    reason: 'review-policy-quiet-window',
  });
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('reviewPolicy copilot-advisory: same fixture still fails until Copilot converges', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({ reviewPolicy: 'copilot-advisory' }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
  assert.equal(verdict.pending, true);
  assert.equal(verdict.ready, false);
});

test('reviewPolicy absent: same fixture still fails until Copilot converges', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'applicable');
  assert.equal(verdict.pending, true);
  assert.equal(verdict.ready, false);
});

test('reviewPolicy invalid: does not widen past copilot-advisory applicability', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({ reviewPolicy: 'not-a-real-policy' }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
  assert.equal(verdict.pending, true);
  assert.equal(verdict.ready, false);
});

test('reviewPolicy external-bot: keeps the configured primaryBotLogin path', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [] }),
    baseOptions({ reviewPolicy: 'external-bot' }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  });
  assert.equal(verdict.pending, true);
  assert.equal(verdict.ready, false);
});

test('#3262: an external primary bot review is found across the REST/GraphQL login-spelling split, both directions', () => {
  // GraphQL-shaped: bare `author.login` with a `Bot` __typename -- matches
  // a `[bot]`-suffixed configured login only because the type proves it is
  // a genuine bot.
  const bareLoginVerdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: 'coderabbitai', __typename: 'Bot' },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          body: '',
        },
      ],
    }),
    baseOptions({ primaryBotLogin: 'coderabbitai[bot]' }),
  );
  assertValidVerdict(bareLoginVerdict);
  assert.equal(bareLoginVerdict.review.found, true);
  assert.equal(bareLoginVerdict.review.matchesHead, true);
  assert.equal(bareLoginVerdict.converged, true);

  // Configured bare, observed `[bot]`-suffixed: matches unconditionally.
  const suffixedLoginVerdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: 'coderabbitai[bot]', __typename: 'Bot' },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          body: '',
        },
      ],
    }),
    baseOptions({ primaryBotLogin: 'coderabbitai' }),
  );
  assertValidVerdict(suffixedLoginVerdict);
  assert.equal(suffixedLoginVerdict.review.found, true);
  assert.equal(suffixedLoginVerdict.review.matchesHead, true);
  assert.equal(suffixedLoginVerdict.converged, true);
});

test('#3262: a reply-only review from the external primary bot does not mask an earlier full on-HEAD review (PR #3160 shape)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          id: 'PRR_full',
          author: { login: 'coderabbitai', __typename: 'Bot' },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          body: '',
        },
        // The reply-only review is fetch-order-latest (as on PR #3160,
        // 2026-09-20T07:17:35Z) but must never win Clause 1's "latest"
        // selection over the full review above.
        {
          id: 'PRR_reply_only',
          author: { login: 'coderabbitai', __typename: 'Bot' },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 1,
          body: '',
          replyOnly: true,
        },
      ],
    }),
    baseOptions({ primaryBotLogin: 'coderabbitai[bot]' }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.found, true);
  assert.equal(verdict.review.reviewId, 'PRR_full');
  assert.equal(verdict.ready, true);
});

test('reviewPolicy human-required wins under idd-claimed with a matching claim (hybrid PR)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
    }),
    baseOptions({
      reviewPolicy: 'human-required',
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'not_applicable',
    reason: 'review-policy-human-required',
  });
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('reviewPolicy human-required does not treat a dirty Copilot review as converged', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 3 })] }),
    baseOptions({ reviewPolicy: 'human-required' }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'not_applicable');
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
});

test('regression: a re-request without a new push supersedes an earlier dirty on-HEAD review', () => {
  // Same commit reviewed twice (a legitimate re-request per this repo's own
  // advisory-wait protocol, AW3 REQUEST_NEEDED, without a new push): the
  // FIRST review found issues; the SECOND (later, superseding) review is
  // clean. Requiring every on-HEAD review to be clean would wrongly block
  // this genuinely-converged PR forever.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ submittedAt: OLD, itemCount: 4 }),
        copilotReview({ submittedAt: RECENT, itemCount: 0 }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.itemCount, 0);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('regression: matchesHead reflects the absolute-latest review, not merely any on-HEAD review', () => {
  // Copilot reviewed the current HEAD first (clean), then its most recent
  // activity overall is a review of a DIFFERENT commit (an unusual
  // force-push/revert-style ordering). The absolute-latest review is the
  // one that must be evaluated, so this must NOT report matchesHead: true
  // off the earlier, now-stale on-HEAD review.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ submittedAt: OLD, commitId: HEAD, itemCount: 0 }),
        copilotReview({
          submittedAt: RECENT,
          commitId: OTHER_SHA,
          itemCount: 0,
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.matchesHead, false);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.converged, false);
});

test('regression: a dirty on-HEAD review is never silently ignored just because its own submittedAt is missing', () => {
  // Both reviews target the current HEAD. The earlier one is clean and has a
  // valid timestamp; the later one carries actionable items but its
  // `submittedAt` is missing (a real, if unlikely, GraphQL possibility).
  // Clause 1 must fail closed here rather than silently trusting the clean
  // review just because it happens to sort more confidently.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ submittedAt: OLD, itemCount: 0 }),
        copilotReview({ submittedAt: null, itemCount: 3 }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.review.itemCount, 3);
  assert.equal(verdict.converged, false);
});

test('regression: resolved bot thread with no disposition marker at all satisfies the thread clause', () => {
  // The issue's Clause 2 is "resolved OR carries a valid disposition
  // marker" -- resolution alone must be sufficient, independent of whether
  // any marker was ever posted.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRT_3',
          isResolved: true,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.blockingCount, 0);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('regression: classifyCopilotAuthoredThreadIds keeps nodes[0] as the originating comment even when a later reply has an invalid createdAt', () => {
  const ids = classifyCopilotAuthoredThreadIds(
    [
      {
        id: 'D',
        comments: {
          nodes: [
            { author: { login: COPILOT_LOGIN }, createdAt: OLD },
            { author: { login: TRUSTED }, createdAt: null },
          ],
        },
      },
    ],
    'copilot',
  );
  assert.deepEqual([...ids], ['D']);
});

// --- 5. valid Reject-disposition ---------------------------------------------

test('valid Reject-disposition: an unresolved bot thread with a fresh Rejected marker satisfies the thread clause', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRT_2',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
              {
                author: { login: TRUSTED },
                body: '**Rejected** — not applicable to this change.',
                createdAt: RECENT,
                updatedAt: RECENT,
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.blockingCount, 0);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

// #3249: same fixture as above, but the trusted `**Rejected**` reply was
// edited after posting -- it must no longer count as a fresh disposition,
// so the thread stays in `threads.blockingIds` (an edited disposition must
// never satisfy or relax this gate, only ordinary unedited feedback can).
test('#3249: an edited trusted Rejected reply leaves the thread in threads.blockingIds', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRT_EDITED_REJECT',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
              {
                author: { login: TRUSTED },
                body: '**Rejected** — not applicable to this change.',
                createdAt: RECENT,
                updatedAt: RECENT,
                lastEditedAt: RECENT,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.blockingCount, 1);
  assert.deepEqual(verdict.threads.blockingIds, ['PRT_EDITED_REJECT']);
  assert.equal(verdict.threads.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

// #3244: `summarizeDispositionEvidenceForGate` (reused unfiltered for
// Clause 2) no longer honors the #2135 review-reply stamp regardless of
// author -- an untrusted account's stamped `**Accepted**` must not clear
// a Copilot-authored thread.
test('untrusted stamped Accepted: a stamped Accepted reply from an untrusted account does not satisfy the thread clause (#3244)', () => {
  const stamp = renderReviewReplyStamp();
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRT_untrusted_stamp',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
              {
                author: { login: 'someone-else' },
                body: `**Accepted** — extracted in abc123\n\n${stamp}`,
                createdAt: RECENT,
                updatedAt: RECENT,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.blockingCount, 1);
  assert.deepEqual(verdict.threads.blockingIds, ['PRT_untrusted_stamp']);
  assert.equal(verdict.threads.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('untrusted stamped Accepted: the same stamped Accepted reply from a trusted marker actor satisfies the thread clause (#3244)', () => {
  const stamp = renderReviewReplyStamp();
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRT_trusted_stamp',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
              {
                author: { login: TRUSTED },
                body: `**Accepted** — extracted in abc123\n\n${stamp}`,
                createdAt: RECENT,
                updatedAt: RECENT,
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.blockingCount, 0);
  assert.ok(!verdict.threads.blockingIds.includes('PRT_trusted_stamp'));
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

// --- #4306: a reply on a pending decision does not settle the thread -------
//
// Observed 2026-10-14 on PR #4271 (issue #4244): the worker answered a Copilot
// thread with a stamped `**Accepted**` reply whose body left the forged-receipt
// question to the maintainer, and this gate counted the thread as settled.
// Recorded verdicts for the two fixtures below: before the fix, fixture 1
// read `converged: true, ready: true, reasons: []`; after it, `converged:
// false, ready: false` with a reason that names the thread.

const PENDING_PARAGRAPH =
  "**Awaiting maintainer decision** — whether a forged receipt with the installer's own content must be refused needs a provenance mechanism.";

function pendingDecisionThread(
  id: string,
  replies: { body: string; createdAt?: string; lastEditedAt?: string | null }[],
) {
  return {
    id,
    isResolved: false,
    comments: {
      nodes: [
        {
          author: { login: COPILOT_LOGIN },
          body: 'A forged file record can name a user-owned file.',
          createdAt: OLD,
          updatedAt: OLD,
        },
        ...replies.map((reply) => ({
          author: { login: TRUSTED },
          body: reply.body,
          createdAt: reply.createdAt ?? RECENT,
          updatedAt: reply.createdAt ?? RECENT,
          lastEditedAt: reply.lastEditedAt ?? null,
        })),
      ],
    },
  };
}

function verdictForThreads(
  threads: ReturnType<typeof pendingDecisionThread>[],
) {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()], threads }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  return verdict;
}

test('#4306: a stamped Accepted reply that carries a pending-decision paragraph does not settle the thread, and the reason names it', () => {
  const stamp = renderReviewReplyStamp();
  const verdict = verdictForThreads([
    pendingDecisionThread('PRRT_pending_accepted', [
      {
        body: `**Accepted** (defect part), fixed in b7f957284.\n\n${PENDING_PARAGRAPH}\n\n${stamp}`,
      },
    ]),
  ]);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.threads.satisfied, false);
  assert.deepEqual(verdict.threads.blockingIds, ['PRRT_pending_accepted']);
  assert.deepEqual(verdict.threads.pendingDecisionIds, [
    'PRRT_pending_accepted',
  ]);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.equal(verdict.reasons.length, 1);
  const [reason] = verdict.reasons;
  assert.match(reason ?? '', /PRRT_pending_accepted/);
  assert.match(reason ?? '', /hold a pending decision/);
  assert.match(reason ?? '', /Awaiting maintainer decision/);
  assert.doesNotMatch(reason ?? '', /neither resolved nor validly/);
});

test('#4306: a stamped plain hold reads as the same pending decision', () => {
  const stamp = renderReviewReplyStamp();
  const verdict = verdictForThreads([
    pendingDecisionThread('PRRT_pending_hold', [
      { body: `${PENDING_PARAGRAPH}\n\n${stamp}` },
    ]),
  ]);
  assert.deepEqual(verdict.threads.pendingDecisionIds, ['PRRT_pending_hold']);
  assert.equal(verdict.converged, false);
  assert.match(verdict.reasons.join('\n'), /PRRT_pending_hold/);
});

test('#4306: an edited pending reply still holds the thread', () => {
  const verdict = verdictForThreads([
    pendingDecisionThread('PRRT_pending_edited', [
      {
        body: `**Accepted** (part).\n\n${PENDING_PARAGRAPH}`,
        lastEditedAt: RECENT,
      },
    ]),
  ]);
  assert.deepEqual(verdict.threads.pendingDecisionIds, ['PRRT_pending_edited']);
  assert.equal(verdict.converged, false);
});

test('#4306: an Accepted reply that only quotes the marker as code, mid-sentence, or in hidden HTML stays settled', () => {
  const stamp = renderReviewReplyStamp();
  const quoted = [
    `**Accepted** — dropped the \`**Awaiting maintainer decision**\` hold: fixed in abc1234.\n\n${stamp}`,
    `**Accepted** — the earlier **Awaiting maintainer decision** hold is gone: fixed in abc1234.\n\n${stamp}`,
    `**Accepted** — fixed in abc1234.\n\n\`\`\`\n${PENDING_PARAGRAPH}\n\`\`\`\n\n${stamp}`,
    `**Accepted** — fixed in abc1234.\n\n> ${PENDING_PARAGRAPH}\n\n${stamp}`,
    // Hidden text is not a hold either (#4332): a multi-line HTML comment or
    // `<div>` block carries the paragraph out of sight.
    `**Accepted** — fixed in abc1234.\n\n<!--\n${PENDING_PARAGRAPH}\n-->\n\n${stamp}`,
    `**Accepted** — fixed in abc1234.\n\n<div>\n${PENDING_PARAGRAPH}\n</div>\n\n${stamp}`,
  ];
  for (const body of quoted) {
    const verdict = verdictForThreads([
      pendingDecisionThread('PRRT_quoted', [{ body }]),
    ]);
    assert.equal(verdict.threads.satisfied, true, body);
    assert.deepEqual(verdict.threads.pendingDecisionIds, [], body);
    assert.equal(verdict.converged, true, body);
  }
});

test('#4306: the decision ends the hold only when a settled reply follows the pending one', () => {
  const stamp = renderReviewReplyStamp();
  const pending = {
    body: `**Accepted** (defect part).\n\n${PENDING_PARAGRAPH}\n\n${stamp}`,
    createdAt: '2026-07-11T09:00:00Z',
  };
  const decided = {
    body: `**Accepted** — the maintainer chose to document the residual risk: fixed in def5678.\n\n${stamp}`,
    createdAt: '2026-07-11T09:30:00Z',
  };
  const after = verdictForThreads([
    pendingDecisionThread('PRRT_decided', [pending, decided]),
  ]);
  assert.equal(after.threads.satisfied, true);
  assert.equal(after.converged, true);

  // A pending reply posted after a settled one reopens the thread.
  const reopened = verdictForThreads([
    pendingDecisionThread('PRRT_reopened', [
      { ...decided, createdAt: '2026-07-11T09:00:00Z' },
      { ...pending, createdAt: '2026-07-11T09:30:00Z' },
    ]),
  ]);
  assert.deepEqual(reopened.threads.pendingDecisionIds, ['PRRT_reopened']);
  assert.equal(reopened.converged, false);
});

test('#4306: a pending marker from an untrusted author is ordinary feedback, not a pending decision', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [
        {
          id: 'PRRT_untrusted_pending',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit',
                createdAt: OLD,
                updatedAt: OLD,
              },
              {
                author: { login: 'someone-else' },
                body: PENDING_PARAGRAPH,
                createdAt: RECENT,
                updatedAt: RECENT,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.threads.blockingIds, ['PRRT_untrusted_pending']);
  assert.deepEqual(verdict.threads.pendingDecisionIds, []);
  assert.match(verdict.reasons.join('\n'), /neither resolved nor validly/);
});

test('#4306: a pending thread and an undecided thread each get their own reason', () => {
  const stamp = renderReviewReplyStamp();
  const verdict = verdictForThreads([
    pendingDecisionThread('PRRT_pending_mix', [
      { body: `${PENDING_PARAGRAPH}\n\n${stamp}` },
    ]),
    pendingDecisionThread('PRRT_undecided_mix', []),
  ]);
  assert.deepEqual(verdict.threads.blockingIds, [
    'PRRT_pending_mix',
    'PRRT_undecided_mix',
  ]);
  assert.deepEqual(verdict.threads.pendingDecisionIds, ['PRRT_pending_mix']);
  assert.equal(verdict.threads.blockingCount, 2);
  assert.equal(verdict.reasons.length, 2);
  assert.match(
    verdict.reasons[0] ?? '',
    /1 copilot-authored review thread\(s\) are neither resolved nor validly dispositioned: PRRT_undecided_mix$/,
  );
  assert.match(verdict.reasons[1] ?? '', /PRRT_pending_mix/);
  assert.doesNotMatch(verdict.reasons[1] ?? '', /PRRT_undecided_mix/);
});

test('#4306: the posted-items next action names pending threads to skip, and stays when the new item belongs to another review', () => {
  const stamp = renderReviewReplyStamp();
  const postedItems = (
    itemCount: number,
    threads: ReturnType<typeof pendingDecisionThread>[],
  ) => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({ reviews: [copilotReview({ itemCount })], threads }),
      baseOptions(),
    );
    assertValidVerdict(verdict);
    return collectAssertNextActions(verdict).find(
      (item) =>
        item.token ===
        ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_POSTED_ITEMS,
    );
  };
  const hold = () =>
    pendingDecisionThread('PRRT_hold_posted', [
      { body: `${PENDING_PARAGRAPH}\n\n${stamp}` },
    ]);

  // Control: no pending thread keeps today's text.
  const ordinary = postedItems(2, [
    pendingDecisionThread('PRRT_ordinary_posted', []),
  ]);
  assert.match(ordinary?.summary ?? '', /Disposition each thread \(E6\/E13\)/);
  assert.doesNotMatch(ordinary?.summary ?? '', /pending-decision/);

  // A pending thread is named to skip, and the command stays.
  const partial = postedItems(2, [
    hold(),
    pendingDecisionThread('PRRT_ordinary_posted', []),
  ]);
  assert.match(partial?.summary ?? '', /--apply/);
  assert.match(
    partial?.summary ?? '',
    /Do not run it on a pending-decision thread \(PRRT_hold_posted\)/,
  );

  // The latest review has one new item and the only pending thread is an older
  // one: the action is still emitted, because `review.itemCount` covers only
  // the latest review and no pending count is compared against it.
  const older = postedItems(1, [hold()]);
  assert.match(older?.summary ?? '', /--apply/);
  assert.match(older?.summary ?? '', /\(PRRT_hold_posted\)/);
});

test('#4306: the disposition-threads next action tells the agent to hold a pending thread, and keeps its wording otherwise', () => {
  const stamp = renderReviewReplyStamp();
  const threadItem = (verdict: ReturnType<typeof verdictForThreads>) =>
    collectAssertNextActions(verdict).find(
      (item) =>
        item.token ===
        ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_THREADS,
    );

  const ordinary = threadItem(
    verdictForThreads([pendingDecisionThread('PRRT_ordinary', [])]),
  );
  assert.equal(
    ordinary?.summary,
    '1 Copilot thread(s) are unresolved and lack a valid disposition (PRRT_ordinary). Reply with a stamped **Accepted**/**Rejected** and resolve via resolve-review-thread (E6/E13).',
  );

  const pendingOnly = threadItem(
    verdictForThreads([
      pendingDecisionThread('PRRT_hold', [
        { body: `${PENDING_PARAGRAPH}\n\n${stamp}` },
      ]),
    ]),
  );
  assert.match(pendingOnly?.summary ?? '', /\(PRRT_hold\)/);
  assert.match(pendingOnly?.summary ?? '', /hold a pending decision/);
  assert.match(
    pendingOnly?.summary ?? '',
    /do not answer with \*\*Accepted\*\*/,
  );
  assert.doesNotMatch(pendingOnly?.summary ?? '', /Reply with a stamped/);

  const mixed = threadItem(
    verdictForThreads([
      pendingDecisionThread('PRRT_hold', [
        { body: `${PENDING_PARAGRAPH}\n\n${stamp}` },
      ]),
      pendingDecisionThread('PRRT_ordinary', []),
    ]),
  );
  assert.match(
    mixed?.summary ?? '',
    /Reply with a stamped \*\*Accepted\*\*\/\*\*Rejected\*\*/,
  );
  assert.match(mixed?.summary ?? '', /\(PRRT_ordinary\)/);
  assert.match(
    mixed?.summary ?? '',
    /1 of them \(PRRT_hold\) hold a pending decision/,
  );
});

// --- Q1 (roadmap #5544, issue #5546): only a trusted resolver settles an
// Awaiting thread -------------------------------------------------------------
//
// Observed 2026-11-21 on PR #5302: Copilot resolved an outdated thread whose
// newest IDD reply was `**Awaiting maintainer decision**`, and Clause 2 counted
// the thread as settled, because it keeps only unresolved entries. The rows
// below follow the acceptance table of issue #5546; the rows marked "changed"
// there fail on the base commit. Every row sets the permission lookup
// explicitly, and a lookup that must not happen answers `admin`, so a stray
// lookup would flip the verdict as well as show in the call list.

type AuthorityLookup = ExternalCheckWaiverAuthorityLookup | 'throws' | 'absent';

const ADMIN_LOOKUP: AuthorityLookup = { outcome: 'found', roleName: 'admin' };

function recordingAuthority(lookup: AuthorityLookup) {
  const calls: string[] = [];
  const resolveWaiverAuthority =
    lookup === 'absent'
      ? undefined
      : (login: string) => {
          calls.push(login);
          if (lookup === 'throws') {
            throw new Error('collaborator lookup failed');
          }
          return lookup;
        };
  return { calls, resolveWaiverAuthority };
}

/** A Copilot thread whose newest IDD reply is a pending decision, with the
 * given resolution state. `resolvedBy` is left off the object when `undefined`,
 * which is the shape of a payload that predates the field. */
function awaitingThread(
  id: string,
  {
    isResolved,
    resolvedBy,
    reviewId,
  }: {
    isResolved: boolean;
    resolvedBy?: { login?: string | null } | null;
    reviewId?: string;
  },
) {
  const base = pendingDecisionThread(id, [
    { body: `${PENDING_PARAGRAPH}\n\n${renderReviewReplyStamp()}` },
  ]);
  const [opening, ...replies] = base.comments.nodes;
  return {
    ...base,
    isResolved,
    ...(resolvedBy === undefined ? {} : { resolvedBy }),
    comments: {
      nodes: [
        reviewId === undefined
          ? opening
          : { ...opening, pullRequestReview: { id: reviewId } },
        ...replies,
      ],
    },
  };
}

type Clause2Row = {
  name: string;
  thread: ReturnType<typeof awaitingThread>;
  lookup: AuthorityLookup;
  trustedMarkerLogins?: string[];
  advisoryBotLogins?: string[];
  /** `blocks`: the thread stays in `blockingIds` and `pendingDecisionIds`. */
  expect: 'blocks' | 'settles';
  lookups: string[];
};

const Q1_THREAD = 'PRRT_q1';
const Q1_ROWS: Clause2Row[] = [
  {
    name: 'row 1: an unresolved Awaiting thread blocks, with no lookup',
    thread: awaitingThread(Q1_THREAD, { isResolved: false, resolvedBy: null }),
    lookup: ADMIN_LOOKUP,
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 2: a resolver in the trusted set (the IDD-agent set is the trusted set here) settles it, with no lookup',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: TRUSTED },
    }),
    lookup: 'throws',
    expect: 'settles',
    lookups: [],
  },
  {
    name: 'row 3: a trusted marker login settles it, with no lookup',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'Marker-Bot' },
    }),
    lookup: 'throws',
    trustedMarkerLogins: [TRUSTED, 'marker-bot'],
    expect: 'settles',
    lookups: [],
  },
  {
    name: 'row 4a: a login in neither list settles it when its role is maintain',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'Maintainer-A' },
    }),
    lookup: { outcome: 'found', roleName: 'Maintain' },
    expect: 'settles',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 4b: a login in neither list settles it when its role is admin',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'maintainer-a' },
    }),
    lookup: { outcome: 'found', roleName: 'admin' },
    expect: 'settles',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 4c: a login in neither list settles it when its permission is admin',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'maintainer-a' },
    }),
    lookup: { outcome: 'found', permission: 'admin' },
    expect: 'settles',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 5a: a Write collaborator in neither list does not settle it',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'writer-a' },
    }),
    lookup: { outcome: 'found', roleName: 'write', permission: 'write' },
    expect: 'blocks',
    lookups: ['writer-a'],
  },
  {
    name: 'row 5b: a non-collaborator does not settle it',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'stranger' },
    }),
    lookup: { outcome: 'not-collaborator' },
    expect: 'blocks',
    lookups: ['stranger'],
  },
  {
    name: 'row 6a: a lookup that reports an error does not settle it',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'maintainer-a' },
    }),
    lookup: { outcome: 'error' },
    expect: 'blocks',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 6b: a lookup that throws does not settle it, and the verdict still computes',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'maintainer-a' },
    }),
    lookup: 'throws',
    expect: 'blocks',
    lookups: ['maintainer-a'],
  },
  {
    name: 'row 6c: no lookup supplied does not settle it',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'maintainer-a' },
    }),
    lookup: 'absent',
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 7: Copilot resolving it does not settle it, and is never looked up',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'Copilot' },
    }),
    lookup: ADMIN_LOOKUP,
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 8: an advisory bot that is also a trusted marker login does not settle it, and is never looked up',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'coderabbitai' },
    }),
    lookup: ADMIN_LOOKUP,
    trustedMarkerLogins: [TRUSTED, 'coderabbitai'],
    advisoryBotLogins: ['coderabbitai[bot]'],
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 8c: a configured custom advisory bot that is also a trusted marker login does not settle it, and is never looked up',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'custom-reviewer' },
    }),
    lookup: ADMIN_LOOKUP,
    trustedMarkerLogins: [TRUSTED, 'custom-reviewer'],
    advisoryBotLogins: ['custom-reviewer[bot]'],
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 8b: a known review bot resolving it does not settle it either',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'chatgpt-codex-connector' },
    }),
    lookup: ADMIN_LOOKUP,
    trustedMarkerLogins: [TRUSTED, 'chatgpt-codex-connector'],
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9a: a null resolver does not settle it, and nothing is looked up',
    thread: awaitingThread(Q1_THREAD, { isResolved: true, resolvedBy: null }),
    lookup: ADMIN_LOOKUP,
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9b: an absent resolver does not settle it, and nothing is looked up',
    thread: awaitingThread(Q1_THREAD, { isResolved: true }),
    lookup: ADMIN_LOOKUP,
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'row 9c: a resolver with a blank login does not settle it',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: '  ' },
    }),
    lookup: ADMIN_LOOKUP,
    expect: 'blocks',
    lookups: [],
  },
  {
    name: 'a bare login does not match a trusted marker entry that carries the [bot] suffix, so it takes the lookup',
    thread: awaitingThread(Q1_THREAD, {
      isResolved: true,
      resolvedBy: { login: 'release-app' },
    }),
    lookup: { outcome: 'not-collaborator' },
    trustedMarkerLogins: [TRUSTED, 'release-app[bot]'],
    expect: 'blocks',
    lookups: ['release-app'],
  },
];

test('a resolved Awaiting thread blocks Clause 2 unless a trusted login resolved it (Q1)', async (t) => {
  for (const row of Q1_ROWS) {
    await t.test(row.name, () => {
      const { calls, resolveWaiverAuthority } = recordingAuthority(row.lookup);
      const verdict = computeAdvisoryConvergenceVerdict(
        baseInputs({ reviews: [copilotReview()], threads: [row.thread] }),
        baseOptions({
          resolveWaiverAuthority,
          ...(row.trustedMarkerLogins
            ? { trustedMarkerLogins: row.trustedMarkerLogins }
            : {}),
          ...(row.advisoryBotLogins
            ? { advisoryBotLogins: row.advisoryBotLogins }
            : {}),
        }),
      );
      assertValidVerdict(verdict);
      if (row.expect === 'blocks') {
        assert.deepEqual(verdict.threads.blockingIds, [Q1_THREAD]);
        assert.deepEqual(verdict.threads.pendingDecisionIds, [Q1_THREAD]);
        assert.equal(verdict.threads.blockingCount, 1);
        assert.equal(verdict.threads.satisfied, false);
        assert.equal(verdict.converged, false);
        assert.equal(verdict.ready, false);
      } else {
        assert.deepEqual(verdict.threads.blockingIds, []);
        assert.deepEqual(verdict.threads.pendingDecisionIds, []);
        assert.equal(verdict.threads.satisfied, true);
        assert.equal(verdict.converged, true);
        assert.equal(verdict.ready, true);
      }
      assert.deepEqual(calls, row.lookups, 'permission lookups');
    });
  }
});

test('Q1 rows 12 and 13: a settled reply, or no Awaiting reply at all, leaves a resolved thread settled whoever resolved it', () => {
  const stamp = renderReviewReplyStamp();
  const resolvedBy = { login: 'Copilot' };
  const decided = pendingDecisionThread('PRRT_q1_decided', [
    {
      body: `${PENDING_PARAGRAPH}\n\n${stamp}`,
      createdAt: '2026-07-11T09:00:00Z',
    },
    {
      body: `**Accepted** — the maintainer chose to document the residual risk: fixed in def5678.\n\n${stamp}`,
      createdAt: '2026-07-11T09:30:00Z',
    },
  ]);
  // Row 13: a resolved Copilot thread that never had an IDD reply.
  const quiet = pendingDecisionThread('PRRT_q1_quiet', []);
  for (const lookup of [ADMIN_LOOKUP, 'throws', 'absent'] as const) {
    const { calls, resolveWaiverAuthority } = recordingAuthority(lookup);
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [copilotReview()],
        threads: [
          { ...decided, isResolved: true, resolvedBy },
          { ...quiet, isResolved: true, resolvedBy },
        ],
      }),
      baseOptions({ resolveWaiverAuthority }),
    );
    assertValidVerdict(verdict);
    assert.deepEqual(verdict.threads.blockingIds, []);
    assert.equal(verdict.threads.satisfied, true);
    assert.equal(verdict.converged, true);
    assert.deepEqual(calls, []);
  }
});

test('Q1: the Clause 1 override path counts a resolved Awaiting thread that an untrusted account resolved', () => {
  // The latest review has one item and its thread is the Awaiting thread:
  // `latestReviewBlocking` feeds the item-count clause, so an untrusted
  // resolution must keep Clause 1 unsatisfied too, not only Clause 2.
  const verdictFor = (resolvedBy: { login: string }) => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [copilotReview({ id: 'REVIEW_LATEST', itemCount: 1 })],
        threads: [
          awaitingThread('PRRT_q1_latest', {
            isResolved: true,
            resolvedBy,
            reviewId: 'REVIEW_LATEST',
          }),
        ],
      }),
      baseOptions({ resolveWaiverAuthority: () => ({ outcome: 'error' }) }),
    );
    assertValidVerdict(verdict);
    return verdict;
  };
  const untrusted = verdictFor({ login: 'Copilot' });
  assert.equal(untrusted.review.itemCount, 1);
  assert.equal(untrusted.review.satisfied, false);
  assert.equal(untrusted.threads.satisfied, false);
  assert.equal(untrusted.converged, false);

  const trusted = verdictFor({ login: TRUSTED });
  assert.equal(trusted.review.satisfied, true);
  assert.equal(trusted.threads.satisfied, true);
  assert.equal(trusted.converged, true);
});

test('Q1: a resolved Awaiting thread that an untrusted account resolved is listed in resolvedPendingDecisionIds, and the reason and next action say to reopen it', () => {
  const resolvedUntrusted = awaitingThread('PRRT_q1_resolved', {
    isResolved: true,
    resolvedBy: { login: 'Copilot' },
  });
  const stillOpen = awaitingThread('PRRT_q1_open', {
    isResolved: false,
    resolvedBy: null,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      threads: [resolvedUntrusted, stillOpen],
    }),
    baseOptions({
      resolveWaiverAuthority: () => ({ outcome: 'found', roleName: 'admin' }),
    }),
  );
  // Schema-valid, with the new optional field present.
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.threads.blockingIds, [
    'PRRT_q1_resolved',
    'PRRT_q1_open',
  ]);
  assert.deepEqual(verdict.threads.pendingDecisionIds, [
    'PRRT_q1_resolved',
    'PRRT_q1_open',
  ]);
  assert.deepEqual(verdict.threads.resolvedPendingDecisionIds, [
    'PRRT_q1_resolved',
  ]);

  // The Clause 2 pending reason names the resolved thread and says to reopen.
  const pendingReason = verdict.reasons.find((reason) =>
    reason.includes('hold a pending decision'),
  );
  assert.match(pendingReason ?? '', /PRRT_q1_resolved, PRRT_q1_open/);
  assert.match(pendingReason ?? '', /reopen it/);
  assert.match(pendingReason ?? '', /PRRT_q1_resolved already resolved by/);
  assert.doesNotMatch(pendingReason ?? '', /PRRT_q1_open already resolved by/);

  // The disposition-threads next action no longer calls every blocking thread
  // unresolved, and tells the agent to reopen the resolved one.
  const action = collectAssertNextActions(verdict).find(
    (item) =>
      item.token === ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_THREADS,
  );
  assert.match(action?.summary ?? '', /reopen it/);
  assert.match(action?.summary ?? '', /unresolveReviewThread/);
  assert.match(action?.summary ?? '', /\(PRRT_q1_resolved\)/);
  assert.doesNotMatch(action?.summary ?? '', /are unresolved and lack/);
});

test('Q1: without a resolved pending thread, resolvedPendingDecisionIds is absent and the Clause 2 wording is unchanged', () => {
  const controls = [
    // An open Awaiting thread.
    awaitingThread('PRRT_q1_ctrl', { isResolved: false, resolvedBy: null }),
    // A resolved Awaiting thread that a trusted login resolved.
    awaitingThread('PRRT_q1_ctrl', {
      isResolved: true,
      resolvedBy: { login: TRUSTED },
    }),
  ];
  const [open, trusted] = controls.map((thread) => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({ reviews: [copilotReview()], threads: [thread] }),
      baseOptions({ resolveWaiverAuthority: () => ({ outcome: 'error' }) }),
    );
    assertValidVerdict(verdict);
    return verdict;
  });
  assert.equal('resolvedPendingDecisionIds' in (open?.threads ?? {}), false);
  assert.deepEqual(open?.reasons, [
    '1 copilot-authored review thread(s) hold a pending decision, so a stamped **Accepted** does not settle them: PRRT_q1_ctrl -- the newest IDD reply carries **Awaiting maintainer decision**; wait for the maintainer, then post a settled reply and resolve',
  ]);
  const openAction = collectAssertNextActions(open as never).find(
    (item) =>
      item.token === ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_THREADS,
  );
  assert.doesNotMatch(openAction?.summary ?? '', /reopen/);
  assert.match(openAction?.summary ?? '', /are unresolved and lack a valid/);

  assert.equal('resolvedPendingDecisionIds' in (trusted?.threads ?? {}), false);
  assert.deepEqual(trusted?.threads.blockingIds, []);
});

test('Q1: the posted-items next action adds a reopen clause only when a pending thread is already resolved', () => {
  const postedItems = (resolvedBy: { login: string } | null) => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [copilotReview({ itemCount: 2 })],
        threads: [
          awaitingThread('PRRT_q1_posted', {
            isResolved: resolvedBy !== null,
            resolvedBy,
          }),
          pendingDecisionThread('PRRT_q1_plain', []),
        ],
      }),
      baseOptions({ resolveWaiverAuthority: () => ({ outcome: 'error' }) }),
    );
    assertValidVerdict(verdict);
    return collectAssertNextActions(verdict).find(
      (item) =>
        item.token ===
        ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_POSTED_ITEMS,
    );
  };
  const open = postedItems(null);
  assert.match(
    open?.summary ?? '',
    /Do not run it on a pending-decision thread \(PRRT_q1_posted\); those stay open until the maintainer decides\.$/,
  );
  assert.doesNotMatch(open?.summary ?? '', /reopen/);

  const resolved = postedItems({ login: 'Copilot' });
  assert.match(
    resolved?.summary ?? '',
    /A pending-decision thread that was already resolved \(PRRT_q1_posted\) must be reopened \(GraphQL unresolveReviewThread\)\.$/,
  );
});

test('Q1: each resolver login is looked up at most once per verdict, and an id shared by two threads needs every resolver trusted', () => {
  // Two Awaiting threads bound to the latest review (so both the Clause 2 and
  // the Clause 1 filter read them), resolved by the same login: one lookup.
  const { calls, resolveWaiverAuthority } = recordingAuthority({
    outcome: 'not-collaborator',
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_LATEST', itemCount: 2 })],
      threads: [
        awaitingThread('PRRT_q1_a', {
          isResolved: true,
          resolvedBy: { login: 'Stranger' },
          reviewId: 'REVIEW_LATEST',
        }),
        awaitingThread('PRRT_q1_b', {
          isResolved: true,
          resolvedBy: { login: 'stranger' },
          reviewId: 'REVIEW_LATEST',
        }),
      ],
    }),
    baseOptions({ resolveWaiverAuthority }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.threads.resolvedPendingDecisionIds, [
    'PRRT_q1_a',
    'PRRT_q1_b',
  ]);
  assert.deepEqual(calls, ['stranger']);

  // A thread id that two payload entries share is trusted only when both were
  // resolved by a trusted account.
  const shared = (secondResolver: string) => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [copilotReview()],
        threads: [
          awaitingThread('PRRT_q1_dup', {
            isResolved: true,
            resolvedBy: { login: TRUSTED },
          }),
          awaitingThread('PRRT_q1_dup', {
            isResolved: true,
            resolvedBy: { login: secondResolver },
          }),
        ],
      }),
      baseOptions({ resolveWaiverAuthority: () => ({ outcome: 'error' }) }),
    );
    assertValidVerdict(verdict);
    return verdict;
  };
  assert.equal(shared(TRUSTED).threads.satisfied, true);
  assert.equal(shared('Copilot').threads.satisfied, false);
});

// --- 6. deadline-passed-with-waiver -------------------------------------------

test('deadline-passed-with-waiver: a valid maintainer waiver flips a stale-pending PR ready', () => {
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'Copilot review API outage, maintainer verified the diff manually',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // still pending -- the primary bot never reviewed
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waiver.activeClaimId, CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 1);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
});

test('deadline-passed-with-waiver: an edited idd-advisory-convergence waiver does not count toward validCount (kurone-kito/idd-skill#3246)', () => {
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'Copilot review API outage, maintainer verified the diff manually',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // still pending -- the primary bot never reviewed
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          // GitHub reports this comment was body-edited after posting --
          // it must never be trusted as waiver evidence, even though it
          // is otherwise identical to the valid waiver above.
          lastEditedAt: '2026-07-11T10:15:00Z',
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('deadline-passed-with-waiver: a Write-only collaborator waiver does not count toward validCount under the default owners-and-maintainers-only policy (kurone-kito/idd-skill#3250)', () => {
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'Copilot review API outage, maintainer verified the diff manually',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // still pending -- the primary bot never reviewed
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      waiverAuthorityPolicy: 'owners-and-maintainers-only',
      // TRUSTED is only admitted to the trusted-marker-actor set here (via
      // this file's own trustedMarkerLogins fixture), not proven to hold
      // Maintain/Admin -- the authority check now evaluates that live
      // collaborator-permission outcome independently.
      resolveWaiverAuthority: () => ({ outcome: 'found', roleName: 'write' }),
    }),
  );
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('deadline-passed-with-waiver: an otherwise-valid marker does not waive unless this gate is in the configured waivable list', () => {
  // Same valid marker as above, but the repo never opted `idd-advisory-
  // convergence` into `ciGate.externalChecks.waivable` -- only `mode` is
  // "maintainer-authorized". The existing two-dimensional waiver contract
  // (mode AND a per-check registration) must still hold for this gate.
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'Copilot review API outage, maintainer verified the diff manually',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: [], // not registered
    }),
  );
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test("#1512: this repository's own .github/idd/config.json wires the maintainer-waiver backstop end to end", () => {
  // Unlike the tests above (which supply a hand-rolled waiver policy),
  // this one normalizes the REAL repo-committed config and threads its
  // `ciGate.externalCheckWaivers.mode` / `ciGate.externalChecks.waivable`
  // straight into the pure verdict function -- proving the actual
  // shipped config (not just the mechanism in the abstract) makes a
  // post-deadline maintainer waiver for `idd-advisory-convergence` flip
  // `ready` true. See #1512 and #1465.
  const repoPolicy = normalizePolicyConfig(loadJson('.github/idd/config.json'));
  assert.equal(repoPolicy.advisoryWait.convergenceScope, 'idd-claimed');
  assert.equal(
    repoPolicy.ciGate.externalCheckWaivers.mode,
    'maintainer-authorized',
  );
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'repo config regression coverage (#1512)',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: repoPolicy.ciGate.externalCheckWaivers.mode,
      waivableSelectors: repoPolicy.ciGate.externalChecks.waivable,
      waiverMaxValidity: repoPolicy.ciGate.externalCheckWaivers.maxValidity,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

// --- #1905: claimless waiver (claim-id "none") escape hatch ----------------

test('claimless waiver: a maintainer-posted none-claim-id waiver flips a stale-pending claimless PR ready', () => {
  // A genuinely claimless PR (Dependabot, Renovate, ImgBot, or similar):
  // no claim events at all, so `activeClaimId` resolves to '' inside the
  // gate -- exactly the shape `advisoryWait.convergenceScope: "all-prs"`
  // (the documented default) leaves stuck with no way to waive, before
  // #1905's `none` sentinel.
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: TRUSTED,
    claimId: 'none',
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'Dependabot PR has no IDD claim; Copilot review never lands',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // still pending -- the primary bot never reviewed
      claimEvents: [], // no IDD claim at all
      // kurone-kito/idd-skill#3330: empty claim events are also an in-loop
      // released claim. This fixture is a PR with no closing references.
      loopMembership: 'out-of-loop-claimless',
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waiver.activeClaimId, '');
  assert.equal(verdict.waiver.validCount, 1);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
});

test('claimless waiver: a non-none claim id posted on a claimless PR does not waive (still fails closed)', () => {
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: TRUSTED,
    claimId: CLAIM_ID, // not the "none" sentinel, and no claim resolves to match it
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'attempted waiver on a claimless PR with the wrong claim id',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

// --- 7. deadline-passed-no-waiver -----------------------------------------

test('deadline-passed-no-waiver: no waiver comment leaves a stale-pending PR blocked', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [claimComment()] }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('deadline-passed-no-waiver: waiver mode disabled never waives, even with an otherwise-valid marker', () => {
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'attempted waiver while waivers are disabled',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'disabled',
    }),
  );
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('deadline not yet passed: no waiver path is consulted even in maintainer-authorized mode', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [claimComment()] }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
    }),
  );
  assert.equal(verdict.deadline.passed, false);
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.ready, false);
});

test('regression: the deadline-passed reason names the waiver mode instead of implying a waiver would work when waivers are disabled', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents: [claimComment()] }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'disabled',
    }),
  );
  assert.equal(verdict.ready, false);
  assert.match(verdict.reasons.join('\n'), /no waiver is available/);
  assert.doesNotMatch(
    verdict.reasons.join('\n'),
    /no valid maintainer external-check waiver/,
  );
});

test('regression: the default deadline minutes come from the shared advisory-wait-policy constant', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions({ deadlineMinutes: undefined }),
  );
  assert.equal(verdict.deadline.minutes, 1440);
});

test('regression: elapsedMinutes is floored to a non-negative whole number', () => {
  // headObservedAt 90 seconds before `now` -- a fractional 1.5 minutes
  // must floor to 1, not report a fractional value.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions({ headObservedAt: '2026-07-11T11:58:30Z' }),
  );
  assert.equal(verdict.deadline.elapsedMinutes, 1);
  assert.equal(Number.isInteger(verdict.deadline.elapsedMinutes), true);
});

test('regression: elapsedMinutes clamps to 0 instead of going negative when headObservedAt is after now', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions({ headObservedAt: '2026-07-11T13:00:00Z' }), // after NOW
  );
  assert.equal(verdict.deadline.elapsedMinutes, 0);
});

test('deadline clock follows headObservedAt, not the informational headCommittedAt (kurone-kito/idd-skill#3253)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions({ headCommittedAt: OLD, headObservedAt: RECENT }),
  );
  assert.equal(verdict.deadline.headCommittedAt, OLD);
  assert.equal(verdict.deadline.headObservedAt, RECENT);
  assert.equal(verdict.deadline.passed, false);
});

test('deadline clock never falls back to headCommittedAt when headObservedAt is empty (kurone-kito/idd-skill#3253)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions({ headCommittedAt: OLD, headObservedAt: '' }),
  );
  assert.equal(verdict.deadline.headCommittedAt, OLD);
  assert.equal(verdict.deadline.headObservedAt, '');
  assert.equal(verdict.deadline.elapsedMinutes, null);
  assert.equal(verdict.deadline.passed, false);
});

// --- 8. forced-handoff / collaborator-marker-trust claim-resolution parity
// --- (#1344) -- both are opt-in, off-by-default repository features;
// --- `pre-merge-readiness.mts` already threads them into its own
// --- `summarizeClaimValidation` call, this section proves
// --- `advisory-convergence.mts` now agrees with it instead of silently
// --- rejecting a waiver the sibling gate would accept.

const SUCCESSOR_AGENT_ID = 'claude-test-2';
const SUCCESSOR_CLAIM_ID = 'claim-successor';
const HANDOFF_AT = '2026-06-05T00:00:00Z'; // after OLD, before PR_FIRST_COMMIT_AT
const PR_FIRST_COMMIT_AT = '2026-06-10T00:00:00Z';

function forcedHandoffComment({
  newAgentId = SUCCESSOR_AGENT_ID,
  newClaimId = SUCCESSOR_CLAIM_ID,
  contextScope = 'issue-plus-pr',
  linkedPr = '1234',
  createdAt = RECENT,
  author = TRUSTED,
} = {}) {
  const payload = {
    'old-agent-id': AGENT_ID,
    'old-claim-id': CLAIM_ID,
    'new-agent-id': newAgentId,
    'new-claim-id': newClaimId,
    branch: 'issue/1234-test',
    'forced-by': TRUSTED,
    reason: 'operator-approved-recovery',
    timestamp: createdAt,
    'context-scope': contextScope,
    ...(linkedPr ? { 'linked-pr': linkedPr } : {}),
  };
  return {
    author: { login: author },
    // `forced-by` stays TRUSTED regardless of `author` -- a non-default
    // `author` models a collaborator RELAYING a separately-authorized
    // maintainer's approval (`requireAuthorMatchesForcedBy` defaults to
    // `false` for this gate's lenient merge-side resolution, matching
    // `pre-merge-readiness.mts`; see `summarizeClaimValidation`'s own
    // doc comment in protocol-helpers.mts). The comment AUTHOR still must
    // independently pass the trusted-marker-actor gate (idd-claim rule 2)
    // for this marker to be considered at all.
    body: `<!-- forced-handoff: ${JSON.stringify(payload)} -->\n\nForced handoff approved by ${TRUSTED}.`,
    createdAt,
  };
}

/** Defaults to a maintainer-authorized waiver bound to the SUCCESSOR claim
 * (`SUCCESSOR_AGENT_ID`/`SUCCESSOR_CLAIM_ID`), posted by `TRUSTED`. Pass
 * `agentId`/`claimId: AGENT_ID/CLAIM_ID` to bind to the original claim
 * instead (the collaborator-marker-trust tests below, which exercise
 * waiver-author trust in isolation from any forced-handoff transition). */
function waiverComment({
  agentId = SUCCESSOR_AGENT_ID,
  claimId = SUCCESSOR_CLAIM_ID,
  reason = 'maintainer approved after forced-handoff takeover',
  actor = TRUSTED,
}: {
  agentId?: string;
  claimId?: string;
  reason?: string;
  actor?: string;
} = {}) {
  return {
    author: { login: actor },
    body: renderExternalCheckWaiverComment({
      agentId,
      claimId,
      headSha: HEAD,
      checkSelector: 'idd-advisory-convergence',
      reason,
      expiresAt: '2026-07-12T00:00:00Z',
      actor,
    }),
    createdAt: RECENT,
    // #3246: unedited by construction -- this fixture models a
    // freshly-posted marker, never a rewritten one.
    lastEditedAt: null,
  };
}

test('forced-handoff takeover (issue-plus-pr): a waiver bound to the successor claim-id validates', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment(), forcedHandoffComment()],
      comments: [waiverComment()],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      forcedHandoffEnabled: true,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === TRUSTED,
      expectedLinkedPrs: ['1234'],
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waiver.activeClaimId, SUCCESSOR_CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 1);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('forced-handoff takeover (issue-only, predates the PR): honored via prFirstCommitAt, matching pre-merge-readiness.mts Part B (#1058)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [
        claimComment(),
        forcedHandoffComment({
          contextScope: 'issue-only',
          linkedPr: '',
          createdAt: HANDOFF_AT,
        }),
      ],
      comments: [waiverComment()],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      forcedHandoffEnabled: true,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === TRUSTED,
      // Non-empty even for an issue-only marker -- always true in
      // production (`--pr` is required), which is exactly why
      // `prFirstCommitAt` (not just an empty `expectedLinkedPrs`) is
      // required to reach this branch at all.
      expectedLinkedPrs: ['1234'],
      prFirstCommitAt: PR_FIRST_COMMIT_AT,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, SUCCESSOR_CLAIM_ID);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('forced-handoff (issue-only) is rejected once it no longer predates the PR (prFirstCommitAt fails closed)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [
        claimComment(),
        forcedHandoffComment({
          contextScope: 'issue-only',
          linkedPr: '',
          createdAt: HANDOFF_AT,
        }),
      ],
      comments: [waiverComment()],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      forcedHandoffEnabled: true,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === TRUSTED,
      expectedLinkedPrs: ['1234'],
      // The handoff (HANDOFF_AT) no longer predates this -- Part B denies
      // the issue-only allowance, so the claim stays with the ORIGINAL
      // agent and the successor-bound waiver must not validate.
      prFirstCommitAt: '2026-06-01T00:00:01Z',
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('regression: forced-handoff options default OFF -- the marker is inert and a successor-bound waiver never validates', () => {
  // Identical fixture to the first forced-handoff test above, but through
  // `baseOptions()` alone (no forcedHandoffEnabled / isAuthorizedForced-
  // Handoff / expectedLinkedPrs) -- proves the four new options are a
  // true no-op when a caller never sets them, matching today's exact
  // behavior before #1344.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment(), forcedHandoffComment()],
      comments: [waiverComment()],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('collaborator-marker trust (PR side): a waiver from a login outside trustedMarkerActors is honored once it is folded into trustedMarkerLogins', () => {
  // `collectFromGitHub` (I/O layer, not under test here) folds a
  // Write/Maintain/Admin collaborator's login into `trustedMarkerLogins`
  // only when `markerTrust.allowCollaboratorMarkers` /
  // `IDD_TRUST_COLLABORATOR_MARKERS` is enabled -- see
  // `resolveTrustedCollaboratorMarkerLogins`. This test supplies the
  // resolved set directly (the pure-function half of that feature) the
  // same way every other test in this file supplies pre-resolved
  // evidence; the I/O permission lookup itself is not mocked here,
  // matching this codebase's own convention (see
  // `tests/collaborator-permission.test.mts`'s documented #1212 scope
  // note: the `gh api .../permission` subprocess path is deliberately
  // left untested, exercised only via its cache-seeding seam).
  const COLLABORATOR = 'collab-write-user';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        waiverComment({
          agentId: AGENT_ID,
          claimId: CLAIM_ID,
          actor: COLLABORATOR,
        }),
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      trustedMarkerLogins: [TRUSTED, COLLABORATOR],
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 1);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('collaborator-marker trust (claim-issue side): a forced-handoff marker AUTHORED by a login outside trustedMarkerActors is honored once folded into trustedMarkerLogins', () => {
  // Regression coverage added during #1344's own review loop: forced-
  // handoff markers are always posted to the claim ISSUE, never the PR
  // (see `forced-handoff-marker.mts`), so `collectFromGitHub` must fold
  // collaborator-marker-trust logins from the resolved claim issue's
  // comments too, not just PR `comments` -- see
  // `resolveTrustedCollaboratorMarkerLogins`'s call site (the union of
  // `comments` and `claimEvents`, matching `pre-merge-readiness.mts`'s
  // `[...comments, ...claimComments]` exactly). As above, this test
  // supplies the already-resolved `trustedMarkerLogins` directly and
  // proves the CONSEQUENCE: once a Write-permission collaborator's login
  // is trusted, a forced-handoff marker they AUTHORED (relaying a
  // separately-authorized maintainer's approval; see
  // `forcedHandoffComment`'s `author` parameter) is honored the same way
  // a `trustedMarkerActors`-listed author's marker already is.
  const COLLABORATOR = 'collab-write-user';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [
        claimComment(),
        forcedHandoffComment({ author: COLLABORATOR }),
      ],
      comments: [waiverComment()],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      forcedHandoffEnabled: true,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === TRUSTED,
      expectedLinkedPrs: ['1234'],
      trustedMarkerLogins: [TRUSTED, COLLABORATOR],
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, SUCCESSOR_CLAIM_ID);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('regression: collaborator-marker trust defaults OFF -- an untrusted marker author cannot force a handoff even with a valid forced-by maintainer', () => {
  // Companion to both collaborator-marker-trust tests above: identical
  // claim-issue-side fixture, but COLLABORATOR is never added to
  // trustedMarkerLogins (baseOptions()'s default, [TRUSTED]) -- the
  // marker's author fails the trusted-actor gate (idd-claim rule 2)
  // before forced-handoff authorization is even evaluated, so the claim
  // never transfers, regardless of markerTrust being the reason
  // COLLABORATOR was omitted or simply not configured.
  const COLLABORATOR = 'collab-write-user';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [
        claimComment(),
        forcedHandoffComment({ author: COLLABORATOR }),
      ],
      comments: [waiverComment()],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      forcedHandoffEnabled: true,
      isAuthorizedForcedHandoff: (forcedBy) => forcedBy === TRUSTED,
      expectedLinkedPrs: ['1234'],
      // trustedMarkerLogins left at baseOptions()'s default ([TRUSTED]) --
      // COLLABORATOR is never folded in.
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('staleAgeMs: a configured shorter stale window allows a takeover the hardcoded 24h default would reject', () => {
  // claimComment() is dated OLD (2026-06-01T00:00:00Z). TAKEOVER_AT is only
  // 2h later -- fresh under the hardcoded 24h default (takeover rejected,
  // active claim stays CLAIM_ID) but stale under a configured 1h window
  // (takeover accepted, active claim becomes SUCCESSOR_CLAIM_ID). Proves
  // `staleAgeMs` actually reaches `summarizeClaimValidation`, not just that
  // it type-checks.
  const TAKEOVER_AT = '2026-06-01T02:00:00Z';
  const takeoverClaim = {
    author: { login: TRUSTED },
    body: `<!-- claimed-by: ${SUCCESSOR_AGENT_ID} ${SUCCESSOR_CLAIM_ID} supersedes: ${CLAIM_ID} ${TAKEOVER_AT} branch: issue/1234-test -->\n\n_${SUCCESSOR_AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
    createdAt: TAKEOVER_AT,
  };
  const claimEvents = [claimComment(), takeoverClaim];

  const underDefault = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents, comments: [waiverComment()] }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      // staleAgeMs omitted -- hardcoded 24h default; the 2h gap is not stale.
    }),
  );
  assertValidVerdict(underDefault);
  assert.equal(underDefault.waiver.activeClaimId, CLAIM_ID);

  const underConfiguredWindow = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], claimEvents, comments: [waiverComment()] }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      staleAgeMs: 60 * 60 * 1000, // 1h -- the 2h gap now counts as stale.
    }),
  );
  assertValidVerdict(underConfiguredWindow);
  assert.equal(underConfiguredWindow.waiver.activeClaimId, SUCCESSOR_CLAIM_ID);
});

test('waiver: a marker bound to the superseded claim still waives after an in-policy takeover (#2080)', () => {
  const TAKEOVER_AT = '2026-06-01T02:00:00Z';
  const takeoverClaim = {
    author: { login: TRUSTED },
    body: `<!-- claimed-by: ${SUCCESSOR_AGENT_ID} ${SUCCESSOR_CLAIM_ID} supersedes: ${CLAIM_ID} ${TAKEOVER_AT} branch: issue/1234-test -->\n\n_${SUCCESSOR_AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
    createdAt: TAKEOVER_AT,
  };
  const predecessorWaiver = waiverComment({ claimId: CLAIM_ID });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment(), takeoverClaim],
      comments: [predecessorWaiver],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      staleAgeMs: 60 * 60 * 1000,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, SUCCESSOR_CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 1);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('waiver: a two-hop-old claim id does not waive after takeover (#2080)', () => {
  const TAKEOVER_AT = '2026-06-01T02:00:00Z';
  const takeoverClaim = {
    author: { login: TRUSTED },
    body: `<!-- claimed-by: ${SUCCESSOR_AGENT_ID} ${SUCCESSOR_CLAIM_ID} supersedes: ${CLAIM_ID} ${TAKEOVER_AT} branch: issue/1234-test -->\n\n_${SUCCESSOR_AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
    createdAt: TAKEOVER_AT,
  };
  const staleWaiver = waiverComment({ claimId: 'claim-grandparent' });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment(), takeoverClaim],
      comments: [staleWaiver],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      staleAgeMs: 60 * 60 * 1000,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.activeClaimId, SUCCESSOR_CLAIM_ID);
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

// --- 9. sameHeadReroll (#1511) -----------------------------------------------
// --- Bounded same-HEAD advisory reroll evidence: `itemCount` (Clause 1) is
// --- a STATIC submission-time snapshot, so rejecting/resolving every item
// --- in triage never clears it -- `converged` can stay false PERMANENTLY on
// --- a HEAD the bot has already reviewed. This section proves the trigger
// --- condition, the bounded counter (incl. K-exhaustion fall-through), the
// --- inFlight/requestable state machine (resume-safe: derived fresh from
// --- GitHub state, never in-session memory), separateness from
// --- REQUEST_CAP, and that converged/waived/ready never reference this
// --- field group at all.

// 1h before NOW, 1h after RECENT -- old enough that the default 30-min
// advisoryWait.pendingWindow has elapsed by NOW, so a marker at this time is
// never "inFlight" purely from staleness (isolates count/cap assertions from
// the inFlight state machine).
const REROLL_AT = '2026-07-11T11:00:00Z';
// A second, earlier reroll timestamp for the two-marker K-exhaustion case.
const EARLIER_REROLL_AT = '2026-07-11T09:00:00Z';
// 10 min before NOW -- within the default 30-min pendingWindow, so a marker
// at this time (with no fresher review) IS "inFlight".
const REROLL_JUST_NOW = '2026-07-11T11:50:00Z';

/** `advisory-reroll:` marker comment. `createdAt` is the GitHub server
 * timestamp the code must use; `embeddedAt` (defaults to the same value) is
 * the marker body's own agent-supplied timestamp, which several tests below
 * deliberately set to a DIFFERENT (even bogus) value to prove the code never
 * reads it. */
function rerollMarkerComment(
  createdAt: string,
  overrides: {
    login?: string;
    headSha?: string;
    embeddedAt?: string;
    lastEditedAt?: string | null;
  } = {},
) {
  const headSha = overrides.headSha ?? HEAD;
  const embeddedAt = overrides.embeddedAt ?? createdAt;
  return {
    author: { login: overrides.login ?? TRUSTED },
    body: `advisory-reroll: ${AGENT_ID} ${headSha} ${embeddedAt}`,
    createdAt,
    lastEditedAt:
      overrides.lastEditedAt === undefined ? null : overrides.lastEditedAt,
  };
}

test('sameHeadReroll: eligible when matchesHead, itemCount > 0, and no blocking thread -- the exact permanent-block residual', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.converged, false); // the permanent-block bug itself
  assert.equal(verdict.sameHeadReroll.eligible, true);
  assert.equal(verdict.sameHeadReroll.count, 0);
  assert.equal(verdict.sameHeadReroll.cap, 2); // DEFAULT_ADVISORY_SAME_HEAD_REROLL_CAP
  assert.equal(verdict.sameHeadReroll.exhausted, false);
  assert.equal(verdict.sameHeadReroll.latestAt, '');
  assert.equal(verdict.sameHeadReroll.inFlight, false);
  assert.equal(verdict.sameHeadReroll.requestable, true);
});

test('sameHeadReroll: eligible when itemCount is 0 but suppressedCount > 0 (#1880 -- the same static-snapshot recovery shape as itemCount > 0)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: '<details>\n<summary>Suppressed comments (1)</summary>\nnote\n</details>',
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.sameHeadReroll.eligible, true);
  assert.equal(verdict.sameHeadReroll.requestable, true);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, []);
});

test('sameHeadReroll: NOT eligible when itemCount is already 0 (already converged, nothing to reroll)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }), // itemCount: 0 default
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.sameHeadReroll.eligible, false);
  assert.equal(verdict.sameHeadReroll.requestable, false);
});

test('sameHeadReroll: NOT eligible when an unresolved, undispositioned bot thread remains (PATH A work still outstanding)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      threads: [
        {
          id: 'PRT_1',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.satisfied, false);
  assert.equal(verdict.sameHeadReroll.eligible, false);
  assert.equal(verdict.sameHeadReroll.requestable, false);
});

test('sameHeadReroll: NOT eligible when an unaddressed regular comment remains, even with every bot thread resolved (PR #1517 review)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      // No review threads at all -- threadClause is vacuously satisfied --
      // but a regular (non-thread) PR comment from a non-trusted login has
      // no subsequent disposition-marker reply, so genuine triage work is
      // still outstanding even though every Copilot-authored thread is
      // fine. Eligibility must stay false until that is cleared too.
      comments: [
        {
          id: 1,
          createdAt: OLD,
          body: 'please double check this edge case',
          author: { login: 'some-reviewer' },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.sameHeadReroll.eligible, false);
  assert.equal(verdict.sameHeadReroll.requestable, false);
});

test('sameHeadReroll: NOT eligible when matchesHead is false (bot has not reviewed current HEAD)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ commitId: OTHER_SHA, itemCount: 2 })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.sameHeadReroll.eligible, false);
  assert.equal(verdict.sameHeadReroll.requestable, false);
});

test('sameHeadReroll: a trusted same-HEAD marker counts and is not yet exhausted under the default cap', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_AT)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.count, 1);
  assert.equal(verdict.sameHeadReroll.exhausted, false);
  assert.equal(verdict.sameHeadReroll.latestAt, REROLL_AT);
  assert.equal(verdict.sameHeadReroll.requestable, true);
});

// #3249: `advisory-reroll:` is a restrict-only marker (the issue's own
// exception list) -- ignoring an edited copy would LOWER the count and
// could lift an exhausted budget, the opposite direction of every other
// family this issue tightens. An edited trusted marker must therefore keep
// counting toward the same-HEAD reroll budget, exactly like the unedited
// case above.
test('#3249: an edited trusted same-HEAD reroll marker still counts toward the budget (restrict-only, unchanged)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_AT, { lastEditedAt: RECENT })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.count, 1);
  assert.equal(verdict.sameHeadReroll.exhausted, false);
  assert.equal(verdict.sameHeadReroll.latestAt, REROLL_AT);
  assert.equal(verdict.sameHeadReroll.requestable, true);
});

test('sameHeadReroll: K-exhaustion -- two trusted same-HEAD markers hit the default cap of 2, blocking a further reroll', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [
        rerollMarkerComment(EARLIER_REROLL_AT),
        rerollMarkerComment(REROLL_AT),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.eligible, true); // still eligible in principle
  assert.equal(verdict.sameHeadReroll.count, 2);
  assert.equal(verdict.sameHeadReroll.exhausted, true);
  assert.equal(verdict.sameHeadReroll.requestable, false); // but budget is spent
  assert.equal(verdict.sameHeadReroll.latestAt, REROLL_AT); // the LATER of the two
});

test('sameHeadReroll: configurable cap (sameHeadRerollCap: 1) exhausts after a single reroll', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_AT)],
    }),
    baseOptions({ sameHeadRerollCap: 1 }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.cap, 1);
  assert.equal(verdict.sameHeadReroll.count, 1);
  assert.equal(verdict.sameHeadReroll.exhausted, true);
  assert.equal(verdict.sameHeadReroll.requestable, false);
});

test('regression: sameHeadRerollCap: 0 or negative fails closed to the default cap instead of silently exhausting immediately (PR #1517 review)', () => {
  const zero = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })] }),
    baseOptions({ sameHeadRerollCap: 0 }),
  );
  assertValidVerdict(zero);
  assert.equal(zero.sameHeadReroll.cap, 2); // default, not 0
  assert.equal(zero.sameHeadReroll.exhausted, false);

  const negative = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })] }),
    baseOptions({ sameHeadRerollCap: -1 }),
  );
  assertValidVerdict(negative);
  assert.equal(negative.sameHeadReroll.cap, 2); // default, not -1
  assert.equal(negative.sameHeadReroll.exhausted, false);
});

test('regression: pendingWindowMinutes: 0 or negative fails closed to the default window instead of breaking inFlight (PR #1517 review)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_JUST_NOW)],
    }),
    baseOptions({ pendingWindowMinutes: 0 }),
  );
  assertValidVerdict(verdict);
  // With the default 30-min window (not the invalid 0), a marker posted 10
  // min ago is still inFlight -- proving the invalid value was rejected,
  // not merely tolerated by coincidence.
  assert.equal(verdict.sameHeadReroll.inFlight, true);
});

test('sameHeadReroll: inFlight while a recent marker exists and no fresher review has landed yet', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_JUST_NOW)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.count, 1);
  assert.equal(verdict.sameHeadReroll.exhausted, false);
  assert.equal(verdict.sameHeadReroll.inFlight, true);
  assert.equal(verdict.sameHeadReroll.requestable, false); // in flight -- do not repost
});

test('sameHeadReroll: inFlight clears once the bot submits a review AFTER the reroll marker, even if itemCount is still non-zero (routed to E1, never suppressed)', () => {
  const laterReview = '2026-07-11T11:55:00Z'; // after REROLL_JUST_NOW, within the pending window
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 3, submittedAt: laterReview })],
      comments: [rerollMarkerComment(REROLL_JUST_NOW)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, 3); // a flat/worse re-review -- not converged
  assert.equal(verdict.sameHeadReroll.inFlight, false); // but the request WAS answered
  assert.equal(verdict.sameHeadReroll.requestable, true); // free to try again (or fall through)
});

test('sameHeadReroll: inFlight clears once the pending window elapses even with no fresher review at all (do not wait forever)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      // The review PREDATES the reroll marker (no answer has arrived), yet
      // REROLL_AT is over 30 minutes before NOW -- the default
      // advisoryWait.pendingWindow has elapsed, so waiting is abandoned.
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_AT)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.inFlight, false);
  assert.equal(verdict.sameHeadReroll.requestable, true);
});

test('sameHeadReroll: an untrusted marker author is not counted', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_AT, { login: 'random-passerby' })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.count, 0);
  assert.equal(verdict.sameHeadReroll.latestAt, '');
});

test('sameHeadReroll: a marker whose embedded HEAD SHA does not match current HEAD is not counted', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [rerollMarkerComment(REROLL_AT, { headSha: OTHER_SHA })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.count, 0);
});

test('regression: a malformed reroll marker (bad timestamp, or trailing prose) is not counted, matching the canonical OPERATIONAL_MARKERS shape (PR #1517 review)', () => {
  const badTimestamp = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `advisory-reroll: ${AGENT_ID} ${HEAD} not-a-timestamp`,
          createdAt: REROLL_AT,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(badTimestamp);
  assert.equal(badTimestamp.sameHeadReroll.count, 0);

  const trailingProse = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `advisory-reroll: ${AGENT_ID} ${HEAD} ${REROLL_AT} please review soon`,
          createdAt: REROLL_AT,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(trailingProse);
  assert.equal(trailingProse.sameHeadReroll.count, 0);
});

test('sameHeadReroll: latestAt uses the GitHub comment createdAt, never the embedded (agent-supplied) timestamp', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [
        rerollMarkerComment(REROLL_AT, { embeddedAt: '1999-01-01T00:00:00Z' }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.latestAt, REROLL_AT);
});

test('sameHeadReroll: separateness from REQUEST_CAP -- an advisory-wait: marker (distinct prefix) is never counted as a reroll', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `advisory-wait: ${AGENT_ID} ${HEAD} ${REROLL_AT}`,
          createdAt: REROLL_AT,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.count, 0);
  assert.equal(verdict.sameHeadReroll.requestable, true);
});

test('regression: converged/waived/ready are identical with and without advisory-reroll: markers present -- sameHeadReroll never affects the gate exit code', () => {
  const inputsWithoutMarker = baseInputs({
    reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
  });
  const inputsWithMarkers = baseInputs({
    reviews: [copilotReview({ itemCount: 2, submittedAt: RECENT })],
    comments: [
      rerollMarkerComment(EARLIER_REROLL_AT),
      rerollMarkerComment(REROLL_AT),
    ],
  });
  const without = computeAdvisoryConvergenceVerdict(
    inputsWithoutMarker,
    baseOptions(),
  );
  const with_ = computeAdvisoryConvergenceVerdict(
    inputsWithMarkers,
    baseOptions(),
  );
  assertValidVerdict(without);
  assertValidVerdict(with_);
  // The only field group allowed to differ is sameHeadReroll itself (count/
  // exhausted/latestAt/requestable move; eligible does not, since it never
  // looks at markers at all).
  assert.equal(without.sameHeadReroll.count, 0);
  assert.equal(with_.sameHeadReroll.count, 2);
  assert.equal(with_.sameHeadReroll.exhausted, true);
  assert.equal(without.converged, with_.converged);
  assert.equal(without.waived, with_.waived);
  assert.equal(without.ready, with_.ready);
  assert.equal(without.pending, with_.pending);
  assert.deepEqual(without.review, with_.review);
  assert.deepEqual(without.threads, with_.threads);
});

// --- 9b. sameHeadReroll.ineligibleReasons / dispositionEvidence (#1719) -----
// --- `eligible` is a conjunction of seven boolean terms (see the
// --- computation in advisory-convergence.mts); `ineligibleReasons` is
// --- derived from the SAME seven terms (`.every()` / `.filter().map()`
// --- over one shared array), so the two can never disagree. This section
// --- proves: the known-token set stays pinned to exactly seven (so a
// --- term added to the conjunction without a paired token trips a test),
// --- the array is empty exactly when eligible is true, each term
// --- produces its own token when it is the (sole, where isolable)
// --- failing one, and the `dispositionEvidence` counters that feed one
// --- of those terms are exposed on the report.

test('ineligibleReasons: the known-token set is pinned to exactly the seven eligibility terms', () => {
  // An 8th conjunct added to `sameHeadRerollEligible` without a paired
  // token in `SAME_HEAD_REROLL_INELIGIBLE_REASON` would leave this set
  // at 7, failing this pin -- the reviewer must touch this test to add
  // one.
  assert.deepEqual(
    Object.values(SAME_HEAD_REROLL_INELIGIBLE_REASON).sort(),
    [
      'already-satisfied-via-review-ack',
      'missing-regular-comment-disposition',
      'review-item-count-not-positive',
      'review-item-count-unknown',
      'review-pending',
      'scope-not-applicable',
      'unresolved-copilot-threads',
    ].sort(),
  );
});

test('ineligibleReasons: empty exactly when eligible is true', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.sameHeadReroll.eligible, true);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, []);
});

test('ineligibleReasons: scope-not-applicable fires alone when applicability is not_applicable', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })], claimEvents: [] }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'feature/no-claim',
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'not_applicable');
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.SCOPE_NOT_APPLICABLE,
  ]);
});

test('ineligibleReasons: scope-not-applicable also fires alone when applicability is indeterminate (#1686)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      claimEvents: [claimComment()],
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-different',
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'indeterminate');
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.SCOPE_NOT_APPLICABLE,
  ]);
});

test('ineligibleReasons: review-pending co-fires with review-item-count-unknown (matchesHead false forces itemCount null)', () => {
  // Not isolable to a single token: `resolveLatestCopilotReviewClause`
  // always reports `itemCount: null` off-HEAD, so these two terms always
  // fail together -- this test documents that coupling rather than
  // asserting an unreachable single-token result.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ commitId: OTHER_SHA, itemCount: 2 })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_PENDING,
    SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_ITEM_COUNT_UNKNOWN,
  ]);
});

test('ineligibleReasons: unresolved-copilot-threads fires alone when only the thread term fails', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      threads: [
        {
          id: 'PRT_ISOLATE_THREAD',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.satisfied, false);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.UNRESOLVED_COPILOT_THREADS,
  ]);
});

test('ineligibleReasons: missing-regular-comment-disposition fires alone when only the disposition term fails', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      comments: [
        {
          id: 1,
          createdAt: OLD,
          body: 'please double check this edge case',
          author: { login: 'some-reviewer' },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.dispositionEvidence.missingRegularCommentCount, 1);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.MISSING_REGULAR_COMMENT_DISPOSITION,
  ]);
});

// #3337: `computeAdvisoryConvergenceVerdict` reuses
// `summarizeDispositionEvidenceForGate` with `iddAgentLogins:
// trustedMarkerLogins` (both derived from the same configured set here) --
// so an author outside that set is neither a trusted marker actor nor an
// IDD agent, and their comment's disposition-evidence treatment must not
// depend on whether its first line happens to look like the live-status
// digest marker.
test('#3337: an untrusted author comment produces the same disposition-evidence result whether or not its first line is the digest marker', () => {
  const untrustedAuthor = 'not-a-trusted-marker-actor';
  const buildVerdict = (body: string) =>
    computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [copilotReview({ itemCount: 2 })],
        comments: [
          {
            id: 1,
            createdAt: OLD,
            body,
            author: { login: untrustedAuthor },
          },
        ],
      }),
      baseOptions(),
    );

  const ordinary = buildVerdict('please double check this edge case');
  const digestShaped = buildVerdict(
    `${LIVE_STATUS_DIGEST_MARKER}\n\n| Field | Value |`,
  );

  assertValidVerdict(ordinary);
  assertValidVerdict(digestShaped);
  assert.equal(ordinary.dispositionEvidence.missingRegularCommentCount, 1);
  assert.equal(
    digestShaped.dispositionEvidence.missingRegularCommentCount,
    ordinary.dispositionEvidence.missingRegularCommentCount,
  );
  assert.deepEqual(
    digestShaped.sameHeadReroll.ineligibleReasons,
    ordinary.sameHeadReroll.ineligibleReasons,
  );
});

// #3269: the required check (computeAdvisoryConvergenceVerdict, via its own
// reused summarizeDispositionEvidenceForGate call) must reach the SAME
// verdict as F2's own summarizeDispositionEvidenceForGate call
// (buildPreMergeReadinessSummary, protocol-helpers.mts) for an identical
// enriched thread -- otherwise the two merge gates could disagree about
// whether a verified-cosmetic advisory-bot edit re-blocks. The fixture is
// the real PR #3160 thread PRRT_kwDOSWpaqs6kHP8I / comment 4056226337 (see
// tests/pre-merge-readiness.test.mts's identical fixture for the full
// citation): 3 real revisions where the only post-disposition changes are
// an "Addressed in commit" append and CodeRabbit's own comment-to-reply
// marker rewrite, both verified cosmetic, so the finding dates by its
// createdAt (well before the disposition) rather than its post-cleanup
// updatedAt.
test('#3269: dispositionEvidence.missingThreadCount agrees with F2 for the real PRRT_kwDOSWpaqs6kHP8I fixture', () => {
  const findingText =
    '**Security & Privacy**: the CLI integration fixture never exercises the unauthorized-contributor rejection path.';
  const edits = [
    {
      editedAt: '2026-09-20T07:17:38Z',
      diff: `${findingText}\n\n<!-- This is an auto-generated reply by CodeRabbit -->\n\n✅ Addressed in commit 28c18a9`,
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:57:01Z',
      diff: `${findingText}\n\n<!-- This is an auto-generated comment by CodeRabbit -->\n\n✅ Addressed in commit 28c18a9`,
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
    {
      editedAt: '2026-09-20T05:37:59Z',
      diff: `${findingText}\n\n<!-- This is an auto-generated comment by CodeRabbit -->`,
      editorLogin: 'coderabbitai',
      deletedAt: null,
    },
  ];
  const thread = {
    id: 'PRRT_kwDOSWpaqs6kHP8I',
    isResolved: true,
    comments: {
      nodes: [
        {
          id: 'PRRC_kwDOSWpaqs7xxRoh',
          author: { login: 'coderabbitai', __typename: 'Bot' },
          createdAt: '2026-09-20T05:37:59Z',
          updatedAt: '2026-09-20T12:00:11Z',
          lastEditedAt: '2026-09-20T07:17:38Z',
          body: edits[0].diff,
          userContentEdits: { totalCount: edits.length, edits },
        },
        {
          author: { login: TRUSTED },
          createdAt: '2026-09-20T07:17:35Z',
          updatedAt: '2026-09-20T07:17:35Z',
          lastEditedAt: null,
          body: '**Accepted** — Fixed in 28c18a9.',
        },
      ],
    },
  };

  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ threads: [thread] }),
    baseOptions({ advisoryBotLogins: ['coderabbitai[bot]'] }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.dispositionEvidence.missingThreadCount, 0);

  // F2's own call site (buildPreMergeReadinessSummary,
  // protocol-helpers.mts), replicated here against the SAME thread. A
  // snapshotBoundaryAt well before this PR's own activity keeps the
  // separate "resolved thread predates the snapshot boundary" carve-out
  // from independently clearing the thread, so a passing assertion here
  // demonstrates the SAME verified-cosmetic dating fix, not an unrelated
  // boundary short-circuit.
  const f2Summary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: [TRUSTED],
      trustedMarkerLogins: [TRUSTED],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-09-19T00:00:00Z',
    },
  );
  assert.equal(f2Summary.missingThreadCount, 0);
});

test('ineligibleReasons: review-item-count-unknown fires alone when itemCount is unavailable on a matching-HEAD review', () => {
  // No `itemCount` key at all (rather than an explicit `undefined`
  // override): `Number.isFinite(undefined)` is false, so
  // `resolveLatestCopilotReviewClause` reports `itemCount: null` even
  // though `matchesHead` is true -- unlike the review-pending case above,
  // `review-item-count-not-positive` is deliberately designed NOT to
  // co-fire here (see its "unknown counts as satisfied" doc comment).
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: HEAD,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.review.itemCount, null);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_ITEM_COUNT_UNKNOWN,
  ]);
});

test('ineligibleReasons: review-item-count-not-positive fires alone when itemCount is exactly zero', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }), // itemCount: 0 default
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.converged, true); // already fully converged
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_ITEM_COUNT_NOT_POSITIVE,
  ]);
});

test('reasons: itemCount > 0 with every visible Copilot thread resolved points at the review body (#1719 incident shape)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 1 })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.review.itemCount, 1);
  assert.match(
    verdict.reasons.join('\n'),
    /check the review body directly for an item suppressed due to low confidence/,
  );
});

test('reasons: itemCount > 0 with an unresolved blocking thread does NOT add the review-body pointer (a real thread already explains it)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_BLOCK', itemCount: 2 })],
      threads: [
        {
          id: 'PRT_REAL_BLOCK',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
                // #2050: binds this thread to the review under test so
                // classifyThreadIdsForReview recognizes it as real,
                // review-scoped evidence (not the zero-thread-evidence
                // shape this test is deliberately distinguishing from).
                pullRequestReview: { id: 'REVIEW_BLOCK' },
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.threads.satisfied, false);
  assert.doesNotMatch(
    verdict.reasons.join('\n'),
    /check the review body directly/,
  );
  assert.match(verdict.reasons.join('\n'), /2 actionable item/);
});

// --- 9c. Suppressed-only Copilot review findings (#1880) --------------------

const SUPPRESSED_COMMENTS_BODY = [
  '<details>',
  '<summary>Suppressed comments (1)</summary>',
  '',
  '**tests/idd-onboard.test.mts:2122**',
  '* This test is described as exercising the documented `cspell lint',
  '  "**" --no-progress` command path, but it adds an extra `--no-cache`',
  "  flag that isn't present in the docs or in the repo's own",
  '  `lint:minimum` script. ...',
  '</details>',
].join('\n');

// The same shape with no file or line named: an ack-only case (#2050 / #2056).
const SUPPRESSED_REMARK_BODY = [
  '<details>',
  '<summary>Suppressed comments (1)</summary>',
  '',
  '**Style nit** on the test name, with no file or line.',
  '* This test is described as exercising the documented `cspell lint',
  '  "**" --no-progress` command path, but it adds an extra `--no-cache`',
  "  flag that isn't present in the docs or in the repo's own",
  '  `lint:minimum` script. ...',
  '</details>',
].join('\n');

test('reasons: itemCount 0 with a suppressed-comments body section does NOT converge (PR #1875 commit 9711d404 shape)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body: SUPPRESSED_COMMENTS_BODY }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.review.itemCount, 0);
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.notDeepEqual(verdict.reasons, []);
  assert.match(verdict.reasons.join('\n'), /1 suppressed comment/);
  assert.match(verdict.reasons.join('\n'), /check the review body directly/);
});

test('reasons: itemCount 0 with NO suppressed-comments section still converges normally (no false block)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          // #3258: v2-marker-prefixed so this stays a RECOGNIZED shape --
          // the unrelated collapsed section must not be mistaken for a
          // real "Previously missed" summary, which is what this test
          // actually proves (a recognized-shape body with an unrelated
          // section still converges).
          body: `${MINIMAL_V2_REVIEW_BODY}\n<details>\n<summary>Some unrelated collapsed section</summary>\nnothing suppressed here\n</details>`,
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('reasons: itemCount 0 with a literal empty body does NOT converge (fail-closed, unrecognized shape, #3258)', () => {
  // Before #3258, an absent/empty body silently converged (there was
  // nothing to false-block on). The Groom-hearing maintainer decision
  // reverses that: a Copilot review body matching no known shape is now
  // fail-closed until a trusted review-ack covers it.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 0, body: '' })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'unrecognized');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.match(verdict.reasons.join('\n'), /bodyShape: unrecognized/);
});

test('reasons: a PLAIN-TEXT mention of "Suppressed comments (N)" outside a <summary> tag does NOT false-block (prose-quoted-example class, #1614)', () => {
  // Simulates an advisory bot quoting the phrase back in ordinary review
  // prose (e.g. discussing this very fix's test fixture) rather than a
  // real GitHub-rendered suppressed-comments heading -- the parser must
  // require the literal <summary>...</summary> wrapper, not a bare
  // substring match, or reviewing THIS pull request could self-block it.
  // #3258: v2-marker-prefixed so the body is a recognized shape and this
  // test still isolates the prose-quoting question from the new
  // unrecognized-shape fail-closed rule.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: `${MINIMAL_V2_REVIEW_BODY}\nnit: the test fixture hardcodes the string "Suppressed comments (1)" -- consider extracting it into a shared constant.`,
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('reasons: the literal <summary>...</summary> tag pair QUOTED INSIDE a code span does NOT false-block (PR #1884 Copilot review finding)', () => {
  // A reviewer discussing this exact detection logic could quote the real
  // HTML tags back in inline code or a fenced block rather than plain
  // prose -- the <summary> anchoring alone does not exclude that case;
  // parseSuppressedCommentCount must strip code regions first. #3258:
  // v2-marker-prefixed for the same reason as the test above.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: `${MINIMAL_V2_REVIEW_BODY}\nconsider guarding against a body that contains \`<summary>Suppressed comments (1)</summary>\` as a quoted example rather than a real heading.`,
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('reasons: the literal <summary>...</summary> tag pair QUOTED INSIDE a fenced code block does NOT false-block', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: [
            MINIMAL_V2_REVIEW_BODY,
            'Example of the shape to guard against:',
            '```html',
            '<summary>Suppressed comments (1)</summary>',
            '```',
          ].join('\n'),
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('reasons: itemCount > 0 AND a suppressed section both mentioned, existing #1719 hint path unaffected', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 2, body: SUPPRESSED_COMMENTS_BODY }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, 2);
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.converged, false);
  assert.match(verdict.reasons.join('\n'), /2 actionable item/);
  assert.match(
    verdict.reasons.join('\n'),
    /check the review body directly for an item suppressed due to low confidence/,
  );
  assert.match(verdict.reasons.join('\n'), /1 suppressed comment/);
});

// --- 9d. Copilot "encountered an error" false-empty review (#3015) --------
//
// Observed live on PR #3013 (issue #2986, commit 46bfb73b,
// https://github.com/kurone-kito/idd-skill/pull/3013#pullrequestreview-5212307067,
// submitted 2026-09-15T15:44:53Z): a Copilot review that failed outright
// still carries `itemCount` 0 -- the same false-empty shape #1880 (9c
// above) closed for the "Suppressed comments (N)" case, but with Copilot
// never having reviewed the diff at all rather than folding a low-
// confidence finding into a collapsed section.

const COPILOT_ERROR_REVIEW_BODY =
  'Copilot encountered an error and was unable to review this pull ' +
  'request. You can try again by re-requesting a review.';

test('review: a Copilot error review is the ONLY signal on HEAD -- treated as no review at all, not a covering empty one', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body: COPILOT_ERROR_REVIEW_BODY }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  // Flipping only `satisfied` would not be enough (the issue's own
  // acceptance criteria): the live Clause 1 recomputes `matchesHead` and
  // `itemCount` from the filtered review list, so with the error review
  // excluded there is no Copilot review left at all.
  assert.equal(verdict.review.found, false);
  assert.equal(verdict.review.matchesHead, false);
  assert.equal(verdict.review.itemCount, null);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('review: a Copilot error review on HEAD does NOT un-satisfy an earlier genuine empty Copilot review of the same HEAD', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        // Fetch order: the earlier, genuine empty review comes first...
        copilotReview({ itemCount: 0, submittedAt: OLD }),
        // ...followed by the later error review that must be skipped when
        // selecting the absolute-latest, falling back to the genuine one.
        copilotReview({
          itemCount: 0,
          submittedAt: RECENT,
          body: COPILOT_ERROR_REVIEW_BODY,
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.found, true);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.itemCount, 0);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('review: a genuine empty Copilot review of HEAD (no error body, no suppressed heading) still converges normally', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 0 })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.found, true);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('review: a review body that merely QUOTES the error template inside other prose does NOT match (whole-body equality only, prose-quoting class #1614)', () => {
  // An advisory bot discussing THIS exact fix's own test fixture could
  // quote the sentence back in ordinary review prose alongside other
  // commentary -- whole-body equality (rather than a substring search)
  // already excludes that case, the same protection #1880's suppressed-
  // comments heading needed explicit code-region stripping for. #3258:
  // v2-marker-prefixed so this stays a recognized shape, isolating the
  // prose-quoting question from the new unrecognized-shape fail-closed
  // rule.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: `${MINIMAL_V2_REVIEW_BODY}\nnit: consider quoting "${COPILOT_ERROR_REVIEW_BODY}" verbatim in the regression test instead of paraphrasing it.`,
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.found, true);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('review: #1880 suppressed-comments case is unaffected by the #3015 error-review filter', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body: SUPPRESSED_COMMENTS_BODY }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.matchesHead, true);
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

// --- 9e. Copilot review-body shape classification (#3258) ------------------
//
// Fixtures trimmed (badge-image `<picture>` markup stripped, structural text
// kept) from real Copilot review bodies fetched live via
// `gh api repos/kurone-kito/idd-skill/pulls/<n>/reviews/<id>`.

// PR #3196 review 5288008196 (v2, "Previously missed (1)", 2026-09-23).
const V2_PREVIOUSLY_MISSED_1_BODY = [
  '<!-- ccr-overview-v2 -->',
  '',
  '## Copilot review overview',
  '',
  '### Needs a closer look',
  '',
  'Address the documented instruction ambiguities and add the missing',
  'policy-schema coverage.',
  '',
  '**Review effort:** Lite',
  '**Findings:** None',
  '',
  '<details>',
  '<summary><strong>Previously missed (1)</strong></summary>',
  '',
  "In code that hasn't changed since last review",
  '',
  '<details>',
  '<summary>Add schema tests for valid and malformed union values</summary>',
  '',
  '`schemas/policy.schema.json:353`',
  '',
  'The new union constraints are not exercised through the policy schema.',
  '</details>',
  '</details>',
].join('\n');

// PR #3174 review 5269880575 (v2, "Resolved since last review (2)" +
// "Previously missed (2)", 2026-09-21) -- the resolved section's own count
// (2) coincidentally matches the previously-missed count; suppressedCount
// must come from "Previously missed" only.
const V2_RESOLVED_AND_PREVIOUSLY_MISSED_2_BODY = [
  '<!-- ccr-overview-v2 -->',
  '',
  '## Copilot review overview',
  '',
  '### Needs a closer look',
  '',
  'Add cursor-repeat guards to both pagination implementations to prevent',
  'hangs on malformed or replayed responses.',
  '',
  '**Review effort:** Lite',
  '**Findings:** None',
  '',
  '<details>',
  '<summary><strong>Resolved since last review (2)</strong></summary>',
  '',
  '- [Move hostname options before graphql to support GHES](#discussion_r4064687646)',
  '- [Place gh api hostname flags before the graphql endpoint](#discussion_r4064687609)',
  '</details>',
  '',
  '<details>',
  '<summary><strong>Previously missed (2)</strong></summary>',
  '',
  "In code that hasn't changed since last review",
  '',
  '<details>',
  '<summary>Generated helper can loop forever on repeated pagination cursors</summary>',
  '',
  '`scripts/authoring-owner-provenance.mjs:633`',
  '</details>',
  '',
  '<details>',
  '<summary>Pagination loop fails to reject repeated cursors</summary>',
  '',
  '`src/scripts/authoring-owner-provenance.mts:775`',
  '</details>',
  '</details>',
].join('\n');

// PR #3095 review 5233995834 (legacy, "### Suppressed comments (1)" inside
// a "Review details" block, 2026-09-17).
const LEGACY_SUPPRESSED_1_BODY = [
  '### Needs a closer look',
  '',
  'The regular-comment carve-out lacks a corresponding response and',
  'transition path for resolving maintainer decisions.',
  '',
  '<details>',
  '<summary>Pull request overview</summary>',
  '',
  'Updates E1 review-item filtering to retain plain comments awaiting',
  'maintainer decisions.',
  '</details>',
  '',
  '<details>',
  '<summary>Review details</summary>',
  '',
  '### Suppressed comments (1)',
  '',
  '**idd-template/.github/instructions/idd-review-snapshot.instructions.md:219**',
  '* Once this clause keeps a plain comment with an AMD reply in',
  '  `ReviewItems_snapshot`, the E6 re-entry state machine still only',
  '  covers an resolving maintainer-decision thread.',
  '',
  '- **Files reviewed:** 4/4 changed files',
  '- **Comments generated:** 0',
  '- **Review effort level:** Lite',
  '</details>',
].join('\n');

// PR #3108 review 5236485791 (legacy, "### Suppressed comments (3)" with a
// nested "**Previously missed (3)**" bold line, 2026-09-20) -- the nested
// line must NOT be separately added: suppressedCount stays 3, not 6.
const LEGACY_SUPPRESSED_3_WITH_NESTED_PREVIOUSLY_MISSED_BODY = [
  '### Needs a closer look',
  '',
  'There are a few small but real edge-case mismatches that can cause',
  'incorrect host selection behavior under valid inputs.',
  '',
  '<details>',
  '<summary>Review details</summary>',
  '',
  '### Suppressed comments (3)',
  '',
  '**Previously missed (3)** — in code that has not changed since the',
  'last review.',
  '',
  '**idd-template/.github/workflows/idd-advisory-convergence.yml:591**',
  '* This step intends to mirror the trim check, but treats a',
  '  whitespace-only value as set.',
  '**scripts/gh-exec.mjs:116**',
  '* Same issue as the TypeScript source.',
  '**src/scripts/gh-exec.mts:165**',
  '* Only treats a literal flag token as already having a hostname.',
  '',
  '- **Files reviewed:** 4/4 changed files',
  '- **Comments generated:** 0 new',
  '- **Review effort level:** Lite',
  '</details>',
].join('\n');

for (const [
  label,
  body,
  expectedSuppressedCount,
  expectedShape,
  expectedCitedCount,
] of [
  [
    'PR #3196 review 5288008196 (v2 Previously missed)',
    V2_PREVIOUSLY_MISSED_1_BODY,
    1,
    'overview-v2',
    1,
  ],
  [
    'PR #3174 review 5269880575 (v2, Resolved+Previously missed both (2))',
    V2_RESOLVED_AND_PREVIOUSLY_MISSED_2_BODY,
    2,
    'overview-v2',
    2,
  ],
  [
    'PR #3095 review 5233995834 (legacy Review details)',
    LEGACY_SUPPRESSED_1_BODY,
    1,
    'overview-legacy',
    1,
  ],
  [
    'PR #3108 review 5236485791 (legacy, nested Previously missed not double-counted)',
    LEGACY_SUPPRESSED_3_WITH_NESTED_PREVIOUSLY_MISSED_BODY,
    3,
    'overview-legacy',
    3,
  ],
] as const) {
  test(`review-body shape (#3258): ${label} -> suppressedCount ${expectedSuppressedCount}, no ack does not converge`, () => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({ reviews: [copilotReview({ itemCount: 0, body })] }),
      baseOptions(),
    );
    assertValidVerdict(verdict);
    assert.equal(verdict.review.bodyShape, expectedShape);
    assert.equal(verdict.review.suppressedCount, expectedSuppressedCount);
    assert.equal(verdict.review.satisfied, false);
    assert.equal(verdict.converged, false);
    assert.equal(verdict.ready, false);
  });

  test(`review-body shape (#3258): ${label} -> converges after a trusted review-ack, or one stamped disposition per cited item (#3942)`, () => {
    const ackAfterReview = '2026-07-11T10:30:00Z'; // after copilotReview()'s default RECENT submittedAt
    const ack = {
      author: { login: TRUSTED },
      body: `review-ack: ${AGENT_ID} ${HEAD} ${ackAfterReview}`,
      createdAt: ackAfterReview,
      lastEditedAt: null,
    };
    const disposition = {
      author: { login: TRUSTED },
      body: '**Accepted**: fixed in the PR.\n<!-- idd-skill-review-reply -->',
      createdAt: ackAfterReview,
      lastEditedAt: null,
    };
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [copilotReview({ itemCount: 0, body })],
        comments:
          expectedCitedCount > 0
            ? Array.from({ length: expectedCitedCount }, () => disposition)
            : [ack],
      }),
      baseOptions(),
    );
    assertValidVerdict(verdict);
    assert.equal(verdict.review.suppressedCount, expectedSuppressedCount);
    assert.equal(verdict.review.satisfied, true);
    assert.equal(verdict.converged, true);
    assert.equal(verdict.ready, true);
  });

  if (expectedCitedCount > 0) {
    test(`review-body shape (#3258): ${label} -> a review-ack alone does not clear its cited item(s) (#3942)`, () => {
      const ackAfterReview = '2026-07-11T10:30:00Z';
      const verdict = computeAdvisoryConvergenceVerdict(
        baseInputs({
          reviews: [copilotReview({ itemCount: 0, body })],
          comments: [
            {
              author: { login: TRUSTED },
              body: `review-ack: ${AGENT_ID} ${HEAD} ${ackAfterReview}`,
              createdAt: ackAfterReview,
              lastEditedAt: null,
            },
          ],
        }),
        baseOptions(),
      );
      assertValidVerdict(verdict);
      assert.equal(verdict.review.satisfied, false);
      assert.equal(verdict.converged, false);
    });
  }
}

test('review-body shape (#3258): a v2 body with NO "Previously missed" section still yields suppressedCount 0 and bodyShape overview-v2, satisfied', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: MINIMAL_V2_REVIEW_BODY })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('review-body shape (#3258): a bare "### Suppressed comments (N)" heading with NO overview/details wrapper does NOT count (prose-quoting class, PR #3390 review finding)', () => {
  // A review body that merely discusses this exact heading in ordinary
  // Markdown prose -- no <!-- ccr-overview-v2 -->, no "## Pull request
  // overview" opening, no <details><summary>Review details|Pull request
  // overview</summary> wrapper, and no code span/fence around the
  // heading -- must not be treated as a real legacy suppressed-finding
  // report merely because the bare ATX heading itself matches. Found by
  // Copilot's own review of this PR's HEAD 58f15d8977fbaf3f3cd1ffa00a781c05018a2781
  // ("Require overview markers before classifying legacy reports").
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: [
            'nit: consider how the parser handles a line like',
            '',
            '### Suppressed comments (5)',
            '',
            'when quoted directly in review prose without any wrapping context.',
          ].join('\n'),
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'unrecognized');
  assert.equal(verdict.review.suppressedCount, 0);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.match(verdict.reasons.join('\n'), /bodyShape: unrecognized/);
});

// A plausible but non-template Copilot error sentence -- differs from the
// exact #3015 `COPILOT_ERROR_REVIEW_BODY` template, so `isCopilotErrorReviewBody`
// does not match it either; it carries no v2/legacy signal, so it classifies
// as `unrecognized`.
const UNRECOGNIZED_SHAPE_BODY =
  'Copilot was unable to complete this review due to an internal ' +
  'processing error. Please retry the review request.';

test('review-body shape (#3258): an on-HEAD Copilot review with an unrecognized body shape does NOT converge until a trusted review-ack exists', () => {
  const withoutAck = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: UNRECOGNIZED_SHAPE_BODY })],
    }),
    baseOptions(),
  );
  assertValidVerdict(withoutAck);
  assert.equal(withoutAck.review.bodyShape, 'unrecognized');
  assert.equal(withoutAck.review.suppressedCount, 0);
  assert.equal(withoutAck.review.satisfied, false);
  assert.equal(withoutAck.converged, false);
  assert.equal(withoutAck.ready, false);
  assert.match(withoutAck.reasons.join('\n'), /bodyShape: unrecognized/);
  assert.match(formatAssertNextActions(withoutAck), /unrecognized body shape/);

  const ackAfterReview = '2026-07-11T10:30:00Z';
  const withAck = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: UNRECOGNIZED_SHAPE_BODY })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `review-ack: ${AGENT_ID} ${HEAD} ${ackAfterReview}`,
          createdAt: ackAfterReview,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(withAck);
  assert.equal(withAck.review.satisfied, true);
  assert.equal(withAck.converged, true);
  assert.equal(withAck.ready, true);
});

test('review-body shape (#3258): the same unrecognized body from a configured non-Copilot primaryBotLogin is NOT blocked by this rule', () => {
  const nonCopilotLogin = 'coderabbitai[bot]';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: nonCopilotLogin },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          body: UNRECOGNIZED_SHAPE_BODY,
        },
      ],
    }),
    baseOptions({ primaryBotLogin: nonCopilotLogin }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'unrecognized');
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('dispositionEvidence: exposes missingRegularCommentCount feeding sameHeadReroll.eligible, plus its missingThreadCount sibling', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 2 })],
      comments: [
        {
          id: 1,
          createdAt: OLD,
          body: 'please double check this edge case',
          author: { login: 'some-reviewer' },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.dispositionEvidence.missingRegularCommentCount, 1);
  assert.equal(typeof verdict.dispositionEvidence.missingThreadCount, 'number');
});

test('dispositionEvidence: missingRegularCommentCount is zero when nothing is outstanding', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ itemCount: 2 })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.dispositionEvidence.missingRegularCommentCount, 0);
});

// --- 9d. review-ack disposition-aware Clause 1 (#2050) ----------------------
//
// `copilotReview()`'s default `submittedAt` is `RECENT`
// (2026-07-11T10:00:00Z) -- `ACK_AFTER_REVIEW` / `ACK_BEFORE_REVIEW` are
// chosen relative to it.

const ACK_AFTER_REVIEW = '2026-07-11T10:30:00Z'; // after RECENT
const ACK_BEFORE_REVIEW = OLD; // well before RECENT

/** `review-ack:` marker comment, matching `rerollMarkerComment`'s shape
 * above -- `createdAt` is the GitHub server timestamp the code must use;
 * `embeddedAt` (defaults to the same value) is the marker body's own
 * agent-supplied timestamp, deliberately irrelevant to validity (#2050
 * anchors on the comment's own `createdAt`, never the embedded text). */
function reviewAckComment(
  createdAt: string,
  overrides: {
    login?: string;
    headSha?: string;
    embeddedAt?: string;
    lastEditedAt?: string | null;
  } = {},
) {
  const headSha = overrides.headSha ?? HEAD;
  const embeddedAt = overrides.embeddedAt ?? createdAt;
  return {
    author: { login: overrides.login ?? TRUSTED },
    body: `review-ack: ${AGENT_ID} ${headSha} ${embeddedAt}`,
    createdAt,
    lastEditedAt:
      overrides.lastEditedAt === undefined ? null : overrides.lastEditedAt,
  };
}

test('review-ack: nonzero itemCount with Clause 2 satisfied (via existing thread disposition) converges (#2039 shape)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_LATEST', itemCount: 1 })],
      threads: [
        {
          id: 'PRT_ACK_1',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
                // #2050: binds this thread to the LATEST review specifically
                // (classifyThreadIdsForReview) -- a resolved/dispositioned
                // thread from an OLDER, different review must not stand in
                // for the current review's own coverage.
                pullRequestReview: { id: 'REVIEW_LATEST' },
              },
              {
                author: { login: TRUSTED },
                body: '**Rejected** — not applicable to this change.',
                createdAt: RECENT,
                updatedAt: RECENT,
                lastEditedAt: null,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, 1);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('review-ack: nonzero itemCount with Clause 2 NOT satisfied does not converge, even given a valid review-ack (#2050 acceptance criterion)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_LATEST', itemCount: 1 })],
      threads: [
        {
          id: 'PRT_ACK_2',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
                pullRequestReview: { id: 'REVIEW_LATEST' },
              },
            ],
          },
        },
      ],
      comments: [reviewAckComment(ACK_AFTER_REVIEW)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, 1);
  assert.equal(verdict.threads.satisfied, false);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test("review-ack: an OLDER, already-resolved thread from a DIFFERENT review does not cover the LATEST review's own itemCount (PR #2054 review)", () => {
  // A resolved Copilot thread exists PR-wide (threadClause.satisfied would
  // be true, and copilotThreadCount > 0), but it belongs to an EARLIER
  // review, not the current one -- the latest review's own itemCount: 1
  // has NO thread representation at all. Reusing the PR-wide threadClause
  // alone (without binding to review.reviewId) would incorrectly converge
  // here; classifyThreadIdsForReview must keep it blocked.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          id: 'REVIEW_OLD',
          itemCount: 0,
          submittedAt: OLD,
        }),
        copilotReview({ id: 'REVIEW_LATEST', itemCount: 1 }), // submittedAt: RECENT
      ],
      threads: [
        {
          id: 'PRT_OLD_RESOLVED',
          isResolved: true,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'an older, already-resolved finding',
                createdAt: OLD,
                updatedAt: OLD,
                pullRequestReview: { id: 'REVIEW_OLD' },
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, 1);
  assert.equal(verdict.threads.copilotThreadCount, 1);
  assert.equal(verdict.threads.satisfied, true);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.match(
    verdict.reasons.join('\n'),
    /no copilot-authored review-thread evidence accounts for them/,
  );
});

test('review-ack: an unknown itemCount (null) does not converge even with a resolved review-scoped thread (PR #2054 review)', () => {
  // Copilot + CodeRabbit (independently, #2054 review): the thread-evidence
  // disjunct must fail closed on itemCount: null, not treat "at least one
  // resolved thread exists" as sufficient when the count itself is unknown.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_LATEST', itemCount: null })],
      threads: [
        {
          id: 'PRT_UNKNOWN_COUNT',
          isResolved: true,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'a finding under an unknown item count',
                createdAt: RECENT,
                updatedAt: RECENT,
                pullRequestReview: { id: 'REVIEW_LATEST' },
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, null);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('review-ack: itemCount 2 with only ONE review-scoped resolved thread does not converge (partial coverage, PR #2054 review)', () => {
  // Copilot + CodeRabbit (independently, #2054 review): the thread-evidence
  // disjunct must require as many review-scoped threads as claimed items,
  // not merely "at least one" -- otherwise one posted item stays
  // unaccounted for.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_LATEST', itemCount: 2 })],
      threads: [
        {
          id: 'PRT_PARTIAL_1',
          isResolved: true,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'the only dispositioned finding',
                createdAt: RECENT,
                updatedAt: RECENT,
                pullRequestReview: { id: 'REVIEW_LATEST' },
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.itemCount, 2);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.match(
    verdict.reasons.join('\n'),
    /only 1 of 2 items have copilot-authored review-thread evidence/,
  );
});

test('review-ack: nonzero suppressedCount with a valid post-review ack converges', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [reviewAckComment(ACK_AFTER_REVIEW)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('review-ack: an ack predating the latest review does NOT cover a nonzero suppressedCount', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [reviewAckComment(ACK_BEFORE_REVIEW)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.match(verdict.reasons.join('\n'), /post a trusted review-ack marker/);
});

test('review-ack: an ack from an untrusted login does not count', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [
        reviewAckComment(ACK_AFTER_REVIEW, { login: 'random-contributor' }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
});

test('review-ack: a fresh review submitted after a valid ack invalidates it automatically, no separate invalidation step', () => {
  // The same PR HEAD carries TWO Copilot reviews (an AW6 same-HEAD reroll is
  // a live example) -- the ack posted after the FIRST review must not cover
  // the SECOND, later one.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: SUPPRESSED_REMARK_BODY,
          submittedAt: OLD,
        }),
        copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY }), // submittedAt: RECENT
      ],
      // Posted after the FIRST review (OLD) but before the SECOND (RECENT).
      comments: [reviewAckComment('2026-06-15T00:00:00Z')],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.submittedAt, RECENT);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
});

test('review-ack: a malformed marker (bad timestamp, or trailing prose) is not counted, matching the canonical OPERATIONAL_MARKERS shape', () => {
  const badTimestamp = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `review-ack: ${AGENT_ID} ${HEAD} not-a-timestamp`,
          createdAt: ACK_AFTER_REVIEW,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(badTimestamp);
  assert.equal(badTimestamp.review.satisfied, false);

  const trailingProse = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `review-ack: ${AGENT_ID} ${HEAD} ${ACK_AFTER_REVIEW} please see above`,
          createdAt: ACK_AFTER_REVIEW,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(trailingProse);
  assert.equal(trailingProse.review.satisfied, false);

  // #2054 review: a digit-shaped but semantically invalid embedded
  // calendar date/time (month 99, day 99, hour/minute/second 99) matches
  // the bare digit-count regex but must still be rejected -- proves
  // `isValidIsoTimestamp` is applied to the captured embedded field, not
  // only the digit-shape match.
  const invalidCalendarDate = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [
        {
          author: { login: TRUSTED },
          body: `review-ack: ${AGENT_ID} ${HEAD} 2026-99-99T99:99:99Z`,
          createdAt: ACK_AFTER_REVIEW,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(invalidCalendarDate);
  assert.equal(invalidCalendarDate.review.satisfied, false);
});

test('review-ack: validity is governed by the GitHub createdAt, never the embedded timestamp (asymmetric trust-boundary cases, PR #2054 review)', () => {
  // Post-review createdAt with an OLD/bogus embedded timestamp still
  // counts -- the embedded field is untrusted operator input, never
  // consulted for validity.
  const oldEmbeddedStillCounts = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [reviewAckComment(ACK_AFTER_REVIEW, { embeddedAt: OLD })],
    }),
    baseOptions(),
  );
  assertValidVerdict(oldEmbeddedStillCounts);
  assert.equal(oldEmbeddedStillCounts.review.satisfied, true);

  // Pre-review createdAt with a FUTURE embedded timestamp must NOT count --
  // an operator cannot fake freshness by writing a future date into the
  // marker body; only the GitHub-assigned createdAt is authoritative.
  const futureEmbeddedDoesNotCount = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [
        reviewAckComment(ACK_BEFORE_REVIEW, {
          embeddedAt: '2099-01-01T00:00:00Z',
        }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(futureEmbeddedDoesNotCount);
  assert.equal(futureEmbeddedDoesNotCount.review.satisfied, false);
});

test('review-ack: an ack whose embedded HEAD SHA is not current HEAD does not validate, even when createdAt postdates the newer review (#2056 delayed-POST race)', () => {
  // Marker rendered against HEAD A, PR advances to HEAD B, Copilot
  // reviews B, then the delayed POST lands with createdAt after B's
  // submittedAt. Ordering alone would treat this as an ack of B.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [reviewAckComment(ACK_AFTER_REVIEW, { headSha: OTHER_SHA })],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('review-ack: sameHeadReroll is not eligible/requestable once a valid ack already satisfies the review (#2056)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body: SUPPRESSED_REMARK_BODY })],
      comments: [reviewAckComment(ACK_AFTER_REVIEW)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.sameHeadReroll.eligible, false);
  assert.equal(verdict.sameHeadReroll.requestable, false);
  assert.deepEqual(verdict.sameHeadReroll.ineligibleReasons, [
    SAME_HEAD_REROLL_INELIGIBLE_REASON.ALREADY_SATISFIED_VIA_REVIEW_ACK,
  ]);
});

test('review-ack: a negative itemCount with zero threads does not cover the review (#2056 fail-closed)', () => {
  // Hand-constructed: GraphQL totalCount cannot be negative, but the
  // boundary used to treat `0 >= -1` as coverage. The output itemCount
  // stays the raw -1, which the report schema rejects (minimum: 0), so
  // this case is asserted without assertValidVerdict.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ id: 'REVIEW_NEG', itemCount: -1 })],
    }),
    baseOptions(),
  );
  assert.equal(verdict.review.itemCount, -1);
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

// --- 10. terminal Copilot unavailability (#1570/#1572) ----------------------
// --- The `#1572` terminal-recovery contract (buildCopilotRecoverySummary,
// --- advisory-wait-state.mts) is reused here unmodified: exhausting its
// --- bounded recovery-cycle cap (default 2) and letting its 12h terminal
// --- window elapse proves `terminal.state === "COPILOT_UNAVAILABLE"`. This
// --- section proves the #1570 wiring on top of it: `terminal` is reported
// --- separately from `deadline`, `ready` never flips from
// --- `COPILOT_UNAVAILABLE` alone, a valid maintainer waiver for the SAME
// --- `idd-advisory-convergence` selector opens an INDEPENDENT (potentially
// --- earlier-available) readiness path, every relevant mismatch on that
// --- waiver still blocks, and a late Copilot review on HEAD clears the
// --- terminal hold entirely (recomputed fresh every call, never sticky).

const RECOVERY_ANCHOR_1 = '2026-07-10T00:00:00Z';
const RECOVERY_ANCHOR_2 = '2026-07-10T01:00:00Z';

function terminalRecoveryComments() {
  return [
    {
      author: { login: TRUSTED },
      body: renderAdvisoryWaitRecoveryMarker({
        agentId: AGENT_ID,
        headSha: HEAD,
        timestamp: RECOVERY_ANCHOR_1,
        claimId: CLAIM_ID,
        attempt: 1,
      }),
      createdAt: RECOVERY_ANCHOR_1,
      lastEditedAt: null,
    },
    {
      author: { login: TRUSTED },
      body: renderAdvisoryWaitRecoveryMarker({
        agentId: AGENT_ID,
        headSha: HEAD,
        timestamp: RECOVERY_ANCHOR_2,
        claimId: CLAIM_ID,
        attempt: 2,
      }),
      createdAt: RECOVERY_ANCHOR_2,
      lastEditedAt: null,
    },
  ];
}

function terminalWaiverComment(
  overrides: {
    headSha?: string;
    claimId?: string;
    actor?: string;
    expiresAt?: string;
  } = {},
) {
  const { actor = TRUSTED, ...rest } = overrides;
  return {
    author: { login: actor },
    body: renderExternalCheckWaiverComment({
      agentId: AGENT_ID,
      claimId: CLAIM_ID,
      headSha: HEAD,
      checkSelector: 'idd-advisory-convergence',
      reason:
        'Copilot review API confirmed unavailable; recovery cycles exhausted',
      expiresAt: '2026-07-12T00:00:00Z',
      actor,
      ...rest,
    }),
    createdAt: RECENT,
    // #3246: unedited by construction -- this fixture models a
    // freshly-posted marker, never a rewritten one.
    lastEditedAt: null,
  };
}

test('terminal-unavailable-no-waiver: COPILOT_UNAVAILABLE alone never flips ready, and a maintainer-hold reason is reported', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // Copilot never reviewed this HEAD
      claimEvents: [claimComment()],
      comments: terminalRecoveryComments(),
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT, // the ordinary 24h deadline has NOT passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.terminal.capExhausted, true);
  assert.equal(verdict.terminal.windowElapsed, true);
  assert.equal(verdict.deadline.passed, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.waiver.outageRelieved, false);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
  assert.ok(
    verdict.reasons.some((reason) => reason.includes('terminally unavailable')),
  );
});

test('terminal-unavailable-with-waiver: a valid maintainer waiver flips ready via the terminal path, independent of the ordinary 24h deadline', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [...terminalRecoveryComments(), terminalWaiverComment()],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT, // still NOT past the ordinary deadline
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.deadline.passed, false);
  assert.equal(verdict.waiver.validCount, 1);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
});

test('terminal-unavailable: a waiver bound to a different HEAD does not satisfy the terminal path', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        ...terminalRecoveryComments(),
        terminalWaiverComment({ headSha: OTHER_SHA }),
      ],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('terminal-unavailable: a waiver bound to a different claim-id does not satisfy the terminal path', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        ...terminalRecoveryComments(),
        terminalWaiverComment({ claimId: 'claim-unrelated' }),
      ],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.ready, false);
});

test('terminal-unavailable: a waiver posted by an untrusted actor does not satisfy the terminal path', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        ...terminalRecoveryComments(),
        terminalWaiverComment({ actor: 'random-untrusted-user' }),
      ],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.ready, false);
});

test('terminal-unavailable: an expired waiver does not satisfy the terminal path', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        ...terminalRecoveryComments(),
        terminalWaiverComment({ expiresAt: '2026-07-01T00:00:00Z' }), // before NOW
      ],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.ready, false);
});

test('terminal-unavailable: an otherwise-valid waiver does not satisfy the terminal path unless this selector is configured waivable', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [...terminalRecoveryComments(), terminalWaiverComment()],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: [], // idd-advisory-convergence never registered
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.validCount, 0);
  assert.equal(verdict.ready, false);
});

// --- #2353: provider-outage declaration relief -----------------------

test('outage-relief: an active provider-outage declaration satisfies the terminal path with no waiver marker posted (AC1)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // Copilot never reviewed this HEAD -- CI check un-rerun
      claimEvents: [claimComment()],
      comments: terminalRecoveryComments(), // proves terminalUnavailable, no waiver comment
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT, // the ordinary 24h deadline has NOT passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      outageDeclarationActive: true,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.validCount, 0); // stays direct-waiver-only, per #2021
  assert.equal(verdict.waiver.outageRelieved, true);
  assert.equal(verdict.waived, true);
  assert.equal(verdict.ready, true);
});

test('outage-relief: an active declaration does NOT relieve the deadline-only path (no proven terminal-unavailable state) (AC4)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [], // no recovery markers at all -- terminal stays NOT_TERMINAL
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD, // the ordinary 24h deadline HAS passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      outageDeclarationActive: true,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.terminal.state, 'NOT_TERMINAL');
  assert.equal(verdict.deadline.passed, true);
  assert.equal(verdict.waiver.outageRelieved, false);
  assert.equal(verdict.waived, false);
  assert.equal(verdict.ready, false);
});

test('outage-relief: an active declaration does not relieve a selector outside the configured waivable scope', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: terminalRecoveryComments(),
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: [], // idd-advisory-convergence never registered
      outageDeclarationActive: true,
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.outageRelieved, false);
  assert.equal(verdict.ready, false);
});

test('outage-relief: waiverMode not maintainer-authorized never relieves via a declaration either', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: terminalRecoveryComments(),
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'disabled',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      outageDeclarationActive: true,
    }),
  );
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.waiver.outageRelieved, false);
  assert.equal(verdict.ready, false);
});

test('regression: terminal reports NOT_TERMINAL and never affects ready when no recovery markers exist (backward compatible)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0 })],
      claimEvents: [claimComment()],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.terminal.state, 'NOT_TERMINAL');
  assert.equal(verdict.terminal.reason, 'no-trusted-recovery-markers');
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('late Copilot review recovery: a fresh clean review landing on HEAD clears COPILOT_UNAVAILABLE and converges normally', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, commitId: HEAD })],
      claimEvents: [claimComment()],
      comments: terminalRecoveryComments(),
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.terminal.state, 'NOT_TERMINAL');
  assert.equal(verdict.terminal.reason, 'current-head-review-exists');
  assert.equal(verdict.converged, true);
  assert.equal(verdict.waived, false); // never needed -- the ordinary path resolved it
  assert.equal(verdict.ready, true);
});

// --- 10b. self-referential-bootstrap-auto waiver (kurone-kito/idd-skill#2657)

const BOT_LOGIN = 'github-actions[bot]';
const RUN_ID = '4242424242';
const REPO_FULL_NAME = 'kurone-kito/idd-skill';

function autoWaiverBody(
  overrides: {
    reason?: string;
    runId?: string | null;
    headSha?: string;
    claimId?: string;
    // kurone-kito/idd-skill#2912 (round 3): `agentId` is never consumed
    // by any classification/trust condition an external-check-waiver
    // marker is evaluated against (it names the AGENT that requested
    // the waiver, not the run/claim/HEAD the marker binds to -- see
    // `digestExternalCheckWaiverMarkerBody`'s own doc comment for why
    // that distinction matters), so overriding ONLY this field is the
    // one way to change a marker's exact body text/digest without also
    // tripping an earlier, unrelated rejection reason (wrong claim,
    // wrong HEAD, etc.) -- exactly what the round-3 edit-after-post
    // regression test below needs to isolate the digest check alone.
    agentId?: string;
  } = {},
): string {
  return renderExternalCheckWaiverComment({
    agentId: overrides.agentId ?? 'github-actions-bot',
    claimId: overrides.claimId ?? CLAIM_ID,
    headSha: overrides.headSha ?? HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: overrides.reason ?? SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
    expiresAt: '2026-07-12T00:00:00Z',
    actor: BOT_LOGIN,
    runId: overrides.runId === null ? undefined : (overrides.runId ?? RUN_ID),
  });
}

function acceptedRunLookup() {
  return {
    path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
    headSha: HEAD,
    repositoryFullName: REPO_FULL_NAME,
    event: 'pull_request_target',
  };
}

// kurone-kito/idd-skill#2912: the marker's own `createdAt` in every test
// below that reuses this fixture is `RECENT` (2026-07-11T10:00:00Z) --
// this window brackets it, matching a genuine ~1-minute job execution.
function acceptedRunJobLookup() {
  return {
    conclusion: 'success',
    startedAt: '2026-07-11T09:59:30Z',
    completedAt: '2026-07-11T10:00:30Z',
  };
}

// kurone-kito/idd-skill#2912 (round 2): the decimal comment id the
// accepted marker's own comment carries in every test below that reuses
// these fixtures -- must match `SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX
// + COMMENT_ID` in `acceptedTrustedBindings()` below for
// `verifySelfReferentialBootstrapWaiverArtifactBinding` to accept it.
const COMMENT_ID = '987654321';

// kurone-kito/idd-skill#2912 (round 3): the digest both
// `acceptedRunIdCandidates()` and `acceptedTrustedBindings()` below
// share, computed the same way `collectFromGitHub`'s live comment scan
// and the posting CLI's post-write reconcile both do -- hashing
// `autoWaiverBody()`'s own rendered text, never a hand-typed literal, so
// this fixture can never silently drift from what the render function
// actually produces.
function acceptedBodyDigest() {
  return digestExternalCheckWaiverMarkerBody(autoWaiverBody());
}

function acceptedRunIdCandidates() {
  return {
    [RUN_ID]: [
      { id: COMMENT_ID, createdAt: RECENT, bodyDigest: acceptedBodyDigest() },
    ],
  };
}

function acceptedTrustedBindings() {
  return { [RUN_ID]: [{ id: COMMENT_ID, bodyDigest: acceptedBodyDigest() }] };
}

test('self-referential-bootstrap-auto: a valid auto-waiver makes ready true immediately, before deadlinePassed/terminalUnavailable (regression for the 2026-09-10 self-cancellation shape)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // still pending -- Copilot never reviewed
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT, // deadline has NOT passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.deadline.passed, false);
  assert.equal(verdict.terminal.state, 'NOT_TERMINAL');
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: an indeterminate idd-claimed scope (stale claim history, no currently active claim) rejects an otherwise fully valid none-bound marker (Copilot review, PR #2895, round 10)', () => {
  // Mirrors "idd-claimed scope: a stale trusted claim... yields a failing
  // outcome, not not_applicable (#1686 path 4)": applicability resolves
  // `indeterminate` (`claimMarkerHistoryPresent: true`, no active claim),
  // deliberately NOT `not_applicable` -- the ordinary convergence path
  // stays blocked pending human review. The consumer's own active claim
  // is empty here too, so a none-bound marker would otherwise satisfy
  // `claimBindingSatisfied` and validate through the unconditional
  // auto-waiver branch with no human judgment involved at all, exactly
  // the gap `!scopeBlocksConvergenceEval` (not `!scopeNotApplicable`
  // alone) closes.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [],
      claimMarkerHistoryPresent: true,
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody({ claimId: 'none' }),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'indeterminate',
    reason: 'idd-claimed-claim-history-without-active-claim',
  });
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: ambiguous closing-issue claim candidates reject an otherwise fully valid none-bound marker under the default all-prs scope (Codex review, PR #2895, round 16)', () => {
  // The round 10 test above closes this same "none-bound marker
  // validates with no human judgment involved" gap, but only for
  // `convergenceScope: 'idd-claimed'` -- `scopeIndeterminate` (which
  // that fix gates on) is never non-trivially true under `all-prs`
  // scope, this repository's own configured default, so it provided
  // NO protection there. `claimCandidateAmbiguous` is a SEPARATE
  // signal from the PR's own claim history (which is empty/unclaimed
  // here, same as any ordinary non-IDD-claimed PR under `all-prs`
  // scope) -- it reflects the PR's CLOSING ISSUES each exposing their
  // own active claim, exactly the shape `selectLinkedIssueCandidate`
  // (external-check-waiver.mts) refuses to auto-post ANY marker for.
  // Without gating on it directly here too, a forged `claim-id:none`
  // marker (citing a legitimate, concurrently running
  // `pull_request_target` run -- the run-id check proves only the
  // cited run's own metadata, not that it posted this comment) could
  // validate on exactly the PR the posting helper itself would refuse.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      // No review at all -- isolates `ready` to the waiver path alone,
      // same as the OTHER `all-prs`-scope autoWaiverValid tests in this
      // file (unlike the round 10 `idd-claimed` test above, where
      // `scopeIndeterminate` halts convergence regardless of review
      // state through a different mechanism).
      reviews: [],
      claimEvents: [], // this PR's own branch is unclaimed -- the normal, common `all-prs` shape
      claimCandidateAmbiguous: true, // its closing issues expose multiple active claims
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody({ claimId: 'none' }),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      // Deliberately NOT 'idd-claimed' -- defaults to 'all-prs'.
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a PR that does not touch the trigger-file allowlist is rejected even with an otherwise fully valid marker and run (independent allowlist verification, Codex review, PR #2895)', () => {
  // The four trust conditions on the cited run alone only prove the marker
  // cites SOME genuine `pull_request_target`-triggered run of the correct
  // workflow file/head/repo -- they do not prove THIS PR's own changed
  // files actually matched the allowlist that run's own job re-derives.
  // Every other field here is identical to the fully-accepted case above;
  // only `changedFilePaths` differs, isolating this as the one condition
  // under test.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: ['docs/README.md'],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a pull_request-triggered run is rejected the same way an untrusted actor is (event-type condition)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: { ...acceptedRunLookup(), event: 'pull_request' },
      },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a run whose own workflow path does not match is rejected', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          path: '.github/workflows/lint.yml',
        },
      },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a run bound to a different head SHA is rejected', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: { ...acceptedRunLookup(), headSha: OTHER_SHA },
      },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a run hosted by a different repository is rejected', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          repositoryFullName: 'someone-else/fork',
        },
      },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a run reported with different repository-name casing is still accepted (Copilot review, PR #2895)', () => {
  // GitHub repository owner/name identities are case-insensitive; the
  // Actions runs API can report `head_repository.full_name` in a
  // different case than this invocation's own resolved
  // repositoryFullName without that meaning a different repository.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          repositoryFullName: 'Kurone-Kito/IDD-Skill',
        },
      },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, true);
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: an unresolved repositoryFullName never trusts a run with no repository either (Copilot review, PR #2895)', () => {
  // `String(undefined ?? '') === ''` would otherwise make an ABSENT
  // expected repository equal an absent run.repositoryFullName too (e.g.
  // the Actions API reporting a null head_repository, or this invocation's
  // own owner/repo resolution failing upstream) -- fail closed instead of
  // treating "neither side knows" as a match.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          repositoryFullName: '',
        },
      },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: '',
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a marker missing run-id: never resolves to any lookup, so it is rejected', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody({ runId: null }),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a run-id lookup error (unresolvable run) fails closed', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: { error: 'HTTP 404' } },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a different reason token never counts as this waiver kind', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody({ reason: 'some-other-automated-reason' }),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a human-authored marker with the same reason token never counts (author must be github-actions[bot])', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: waiverMode disabled means no automated waiver either, matching the manual flow', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'disabled',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: an ordinary person-authored waiver keeps its existing deadline-gated behavior unchanged (non-regression)', () => {
  const waiverBody = renderExternalCheckWaiverComment({
    agentId: AGENT_ID,
    claimId: CLAIM_ID,
    headSha: HEAD,
    checkSelector: 'idd-advisory-convergence',
    reason: 'ordinary maintainer waiver, unaffected by #2657',
    expiresAt: '2026-07-12T00:00:00Z',
    actor: TRUSTED,
  });
  const beforeDeadline = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT, // deadline has NOT passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  // Unlike the auto-waiver kind, an ordinary waiver's evidence is not even
  // evaluated before its precondition opens -- `waived` stays `false` here
  // by construction, not merely `unused`.
  assert.equal(beforeDeadline.waived, false);
  assert.equal(beforeDeadline.ready, false);

  const afterDeadline = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: TRUSTED },
          body: waiverBody,
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD, // deadline has passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assert.equal(afterDeadline.ready, true);
});

test('self-referential-bootstrap-auto: an indeterminate branch mismatch with a real bindable claim still validates immediately (#1686 path 3 symmetry)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-different', // branch mismatch -> indeterminate
      headCommittedAt: RECENT,
      headObservedAt: RECENT, // deadline has NOT passed
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'indeterminate');
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: an indeterminate PR with no bindable claim (path 2/4) still cannot be waived, same as the ordinary waiver', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [],
      claimCandidateAmbiguous: true, // #1686 path 2 -- no activeClaimId to bind to
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody({ claimId: CLAIM_ID }),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.applicability.status, 'indeterminate');
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: reasons is empty when a valid auto-waiver makes ready true, even past the deadline (Copilot review, PR #2895)', () => {
  // Before this fix, the pre-existing deadline/terminal reason-push
  // guards only excluded `waived` -- a ready verdict reached solely
  // through `autoWaiverValid` (which is never gated behind
  // deadlinePassed/terminalUnavailable) could carry a stale "deadline
  // passed with no valid waiver" reason directly alongside `ready:
  // true`, contradicting the very first `converged` test's
  // `assert.deepEqual(verdict.reasons, [])` invariant and the
  // `nextActions` doc comment's "empty exactly when ready is true"
  // contract.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [], // still pending -- would otherwise push a reason
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD, // deadline HAS passed -- would otherwise push a reason
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
  assert.deepEqual(verdict.nextActions, []);
});

test('ADVISORY_CONVERGENCE_WORKFLOW_PATH stays a member of SELF_REFERENTIAL_WAIVER_TRIGGER_FILES (Copilot review, PR #2895)', () => {
  // Declared as independent literals (not index-derived) so a future
  // reorder of the allowlist can never silently repoint the workflow-path
  // trust condition -- this pins the two values can never drift apart
  // despite that independence.
  assert.ok(
    (SELF_REFERENTIAL_WAIVER_TRIGGER_FILES as readonly string[]).includes(
      ADVISORY_CONVERGENCE_WORKFLOW_PATH,
    ),
  );
});

test('SELF_REFERENTIAL_WAIVER_TRIGGER_FILES includes the waiver parser/summarizer dependencies (Codex review, PR #2895, round 7)', () => {
  // advisory-convergence.mts directly imports the marker parser/renderer
  // from marker-helpers.mts and the waiver summarizer from
  // protocol-helpers.mts -- a checker repair isolated to either file
  // (exactly what this PR's own earlier commits did to implement
  // run-id:) must still be able to trigger this bypass, or it recreates
  // the deadlock this mechanism exists to solve.
  for (const path of [
    'src/scripts/marker-helpers.mts',
    'src/scripts/protocol-helpers.mts',
    'src/scripts/provider-adapter-github.mts',
  ]) {
    assert.ok(
      (SELF_REFERENTIAL_WAIVER_TRIGGER_FILES as readonly string[]).includes(
        path,
      ),
      `expected ${path} to be a member of SELF_REFERENTIAL_WAIVER_TRIGGER_FILES`,
    );
  }
});

test('SELF_REFERENTIAL_WAIVER_TRIGGER_FILES includes the runtime config (Codex review, PR #2895, round 10)', () => {
  // This repository's own ciGate/advisoryWait policy inputs live in
  // .github/idd/config.json too, same as every other repository's own
  // profile-derived set (resolveSelfReferentialTriggerFiles's own base
  // set) -- a PR repairing this repository's own policy configuration
  // must still be able to trigger this bypass.
  assert.ok(
    (SELF_REFERENTIAL_WAIVER_TRIGGER_FILES as readonly string[]).includes(
      '.github/idd/config.json',
    ),
  );
});

// kurone-kito/idd-skill#4015: decision-rule trigger files never receive the
// self-referential-bootstrap-auto waiver.
test('#4015: every trigger file is in exactly one of the bootstrap and decision-rule lists', () => {
  for (const path of SELF_REFERENTIAL_WAIVER_TRIGGER_FILES) {
    const inBootstrap = (
      SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES as readonly string[]
    ).includes(path);
    const inDecisionRule = (
      SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES as readonly string[]
    ).includes(path);
    assert.ok(
      inBootstrap !== inDecisionRule,
      `expected ${path} in exactly one list (bootstrap=${inBootstrap}, decision-rule=${inDecisionRule})`,
    );
  }
  assert.deepEqual(
    [
      ...SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES,
      ...SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES,
    ].sort(),
    [...SELF_REFERENTIAL_WAIVER_TRIGGER_FILES].sort(),
  );
  assert.deepEqual([...SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES].sort(), [
    'src/scripts/advisory-convergence.mts',
    'src/scripts/advisory-wait-policy.mts',
    'src/scripts/copilot-review-body.mts',
    'src/scripts/low-risk-tier-files.mts',
    'src/scripts/low-risk-tier.mts',
    'src/scripts/protocol-helpers.mts',
    'src/scripts/review-clause.mts',
  ]);
});

test('#4015: the posting workflow keeps both lists in sync with the constants', () => {
  const workflow = readFileSync(
    new URL(
      '../.github/workflows/idd-advisory-convergence.yml',
      import.meta.url,
    ),
    'utf8',
  );
  const readArray = (name: string): string[] => {
    const match = new RegExp(`${name}=\\(([^)]*)\\)`).exec(workflow);
    assert.ok(match, `expected a ${name}=( ... ) array in the workflow`);
    return [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
  };
  assert.deepEqual(
    readArray('ALLOWLIST').sort(),
    [...SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES].sort(),
  );
  assert.deepEqual(
    readArray('DECISION_RULES').sort(),
    [...SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES].sort(),
  );
});

test('#4015: only this source repository resolves a decision-rule list', () => {
  assert.deepEqual(
    resolveSelfReferentialDecisionRuleFiles(REPO_FULL_NAME),
    SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES,
  );
  assert.deepEqual(
    resolveSelfReferentialDecisionRuleFiles('someone-else/adopter-repo'),
    [],
  );
  assert.deepEqual(resolveSelfReferentialDecisionRuleFiles(undefined), []);
});

function decisionRuleVerdict(
  changedFilePaths: string[],
  reviews: AdvisoryConvergenceInputs['reviews'] = [],
  optionOverrides: Partial<AdvisoryConvergenceOptions> = {},
) {
  return computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews,
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths,
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
      decisionRuleApproverLogins: [TRUSTED],
      ...optionOverrides,
    }),
  );
}

function maintainerReview(overrides: Record<string, unknown> = {}) {
  return {
    id: 'maintainer-review',
    author: { login: TRUSTED, __typename: 'User' },
    submittedAt: RECENT,
    commitId: HEAD,
    itemCount: 0,
    body: '',
    state: 'APPROVED',
    ...overrides,
  };
}

test('#4015: a bootstrap-only diff still receives the auto-waiver', () => {
  const verdict = decisionRuleVerdict([
    'src/scripts/provider-adapter-github.mts',
  ]);
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.decisionRuleFilesTouched, false);
  assert.equal(verdict.waiver.autoWaiverValid, true);
  assert.equal(verdict.ready, true);
});

test('#4015: a decision-rule diff receives no auto-waiver and is not ready without approval', () => {
  for (const path of SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES) {
    // A bootstrap file in the same diff does not restore the waiver.
    const verdict = decisionRuleVerdict([
      path,
      ADVISORY_CONVERGENCE_WORKFLOW_PATH,
    ]);
    assertValidVerdict(verdict);
    assert.equal(verdict.waiver.decisionRuleFilesTouched, true);
    assert.equal(verdict.waiver.autoWaiverValid, false);
    assert.equal(verdict.waiver.decisionRuleApprovalValid, false);
    assert.equal(verdict.ready, false);
    assert.ok(
      verdict.reasons.some(
        (reason) =>
          reason.includes(path) &&
          reason.includes('trustedMarkerActors') &&
          // #4050: both routes for the maintainer-authorized waiver.
          reason.includes('deadline') &&
          reason.includes('terminally unavailable'),
      ),
      `expected a decision-rule reason naming ${path} and both waiver routes`,
    );
  }
});

test('#4015: a decision-rule diff passes with a trusted approval of the current HEAD', () => {
  const verdict = decisionRuleVerdict(
    ['src/scripts/protocol-helpers.mts'],
    [maintainerReview()],
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.waiver.decisionRuleApprovalValid, true);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
});

test('#4015 and #4132: a decision-rule diff passes through a converged review with no decision-rule reason', () => {
  for (const path of SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES) {
    const verdict = decisionRuleVerdict([path], [copilotReview()]);
    assertValidVerdict(verdict);
    assert.equal(verdict.waiver.decisionRuleFilesTouched, true);
    assert.equal(verdict.waiver.autoWaiverValid, false);
    // Ready comes from convergence alone: no approval is needed (#4132).
    assert.equal(verdict.waiver.decisionRuleApprovalValid, false);
    assert.equal(verdict.converged, true);
    assert.equal(verdict.ready, true);
    assert.deepEqual(verdict.reasons, []);
  }
});

test('#4015: an approval of an older commit does not count', () => {
  const verdict = decisionRuleVerdict(
    ['src/scripts/advisory-convergence.mts'],
    [maintainerReview({ commitId: OTHER_SHA })],
  );
  assert.equal(verdict.waiver.decisionRuleApprovalValid, false);
  assert.equal(verdict.ready, false);
});

test('#4015: an approval from a login outside trustedMarkerActors does not count', () => {
  const verdict = decisionRuleVerdict(
    ['src/scripts/advisory-convergence.mts'],
    [
      maintainerReview({
        author: { login: 'someone-else', __typename: 'User' },
      }),
    ],
  );
  assert.equal(verdict.waiver.decisionRuleApprovalValid, false);
  assert.equal(verdict.ready, false);
  // The widened marker-trust set alone never authorizes the approval.
  const widened = decisionRuleVerdict(
    ['src/scripts/advisory-convergence.mts'],
    [maintainerReview()],
    { decisionRuleApproverLogins: [] },
  );
  assert.equal(widened.waiver.decisionRuleApprovalValid, false);
  assert.equal(widened.ready, false);
});

test('#4015: a trusted approval does not replace review for a pull request outside the decision-rule list', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [maintainerReview()],
      claimEvents: [claimComment()],
      changedFilePaths: ['docs/README.md'],
    }),
    baseOptions({
      repositoryFullName: REPO_FULL_NAME,
      decisionRuleApproverLogins: [TRUSTED],
    }),
  );
  assert.equal(verdict.waiver.decisionRuleFilesTouched, false);
  assert.equal(verdict.waiver.decisionRuleApprovalValid, false);
  assert.equal(verdict.ready, false);
});

test('#4015: hasTrustedHeadApproval uses the latest gating review per login', () => {
  const approved = maintainerReview({ submittedAt: '2026-07-11T10:00:00Z' });
  const commented = maintainerReview({
    state: 'COMMENTED',
    submittedAt: '2026-07-11T10:30:00Z',
  });
  const changesRequested = maintainerReview({
    state: 'CHANGES_REQUESTED',
    submittedAt: '2026-07-11T11:00:00Z',
  });
  assert.equal(hasTrustedHeadApproval([approved], HEAD, ['Kurone-Kito']), true);
  // A later COMMENTED review does not withdraw the approval.
  assert.equal(
    hasTrustedHeadApproval([approved, commented], HEAD, [TRUSTED]),
    true,
  );
  // A later CHANGES_REQUESTED review does.
  assert.equal(
    hasTrustedHeadApproval([approved, changesRequested], HEAD, [TRUSTED]),
    false,
  );
  // Dismissing the approval changes that same review's state.
  assert.equal(
    hasTrustedHeadApproval([maintainerReview({ state: 'DISMISSED' })], HEAD, [
      TRUSTED,
    ]),
    false,
  );
  assert.equal(hasTrustedHeadApproval([approved], HEAD, []), false);
  assert.equal(hasTrustedHeadApproval([approved], '', [TRUSTED]), false);
});

test('resolveSelfReferentialTriggerFiles: this source repository always resolves its own fixed list, regardless of profile (Codex + Copilot review, PR #2895)', () => {
  for (const profile of [undefined, 'vendored-node', 'package-manager']) {
    assert.deepEqual(
      resolveSelfReferentialTriggerFiles(profile, REPO_FULL_NAME),
      SELF_REFERENTIAL_WAIVER_TRIGGER_FILES,
    );
    // Case-insensitive, matching every other repository-identity
    // comparison in this codebase.
    assert.deepEqual(
      resolveSelfReferentialTriggerFiles(profile, 'Kurone-Kito/IDD-Skill'),
      SELF_REFERENTIAL_WAIVER_TRIGGER_FILES,
    );
  }
});

test('resolveSelfReferentialTriggerFiles: a vendored-node adopter resolves the compiled .mjs paths it actually vends', () => {
  const resolved = resolveSelfReferentialTriggerFiles(
    'vendored-node',
    'someone-else/adopter-repo',
  );
  assert.deepEqual(resolved, [
    'scripts/advisory-convergence.mjs',
    'scripts/advisory-wait-state.mjs',
    'scripts/advisory-wait-policy.mjs',
    'scripts/rerun-advisory-convergence.mjs',
    'scripts/external-check-waiver.mjs',
    'scripts/marker-helpers.mjs',
    'scripts/protocol-helpers.mjs',
    'scripts/provider-adapter-github.mjs',
    '.github/idd/config.json',
    ADVISORY_CONVERGENCE_WORKFLOW_PATH,
    '.github/workflows/idd-advisory-convergence-comment.yml',
  ]);
  // Never this source repository's own .mts sources, which that profile
  // never vends.
  for (const mtsPath of SELF_REFERENTIAL_WAIVER_TRIGGER_FILES) {
    if (mtsPath.endsWith('.mts')) {
      assert.ok(!resolved.includes(mtsPath));
    }
  }
});

test('resolveSelfReferentialTriggerFiles: a package-manager adopter resolves its dependency manifest and lockfiles', () => {
  const resolved = resolveSelfReferentialTriggerFiles(
    'package-manager',
    'someone-else/adopter-repo',
  );
  assert.deepEqual(resolved, [
    'package.json',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    '.github/idd/config.json',
    ADVISORY_CONVERGENCE_WORKFLOW_PATH,
    '.github/workflows/idd-advisory-convergence-comment.yml',
  ]);
});

test('resolveSelfReferentialTriggerFiles: every profile includes the runtime config, not only ephemeral-npx (Codex review, PR #2895, round 8)', () => {
  // Both the posting job and the verdict job check out the trusted
  // default branch, never the PR head, so a PR that fixes a broken
  // checker by migrating helperRuntime.profile itself (e.g.
  // package-manager to ephemeral-npx, to work around a broken
  // lockfile/manager detection) resolves the OLD, still-broken profile
  // on both sides -- scoping the config file to only the profile a PR
  // happens to migrate TO would leave every other profile's own
  // migration-via-config-only fix unable to trigger this bypass.
  for (const profile of ['vendored-node', 'package-manager']) {
    assert.ok(
      resolveSelfReferentialTriggerFiles(
        profile,
        'someone-else/adopter-repo',
      ).includes('.github/idd/config.json'),
    );
  }
});

test('resolveSelfReferentialTriggerFiles: an unrecognized or absent profile resolves only the profile-invariant paths', () => {
  for (const profile of [undefined, 'instructions-only']) {
    assert.deepEqual(
      resolveSelfReferentialTriggerFiles(profile, 'someone-else/adopter-repo'),
      [
        '.github/idd/config.json',
        ADVISORY_CONVERGENCE_WORKFLOW_PATH,
        '.github/workflows/idd-advisory-convergence-comment.yml',
      ],
    );
  }
});

test('resolveSelfReferentialTriggerFiles: an ephemeral-npx adopter resolves its config-pinned package spec too (Codex review, PR #2895, round 6)', () => {
  // That profile selects its checker version via
  // helperRuntime.packageSpec in .github/idd/config.json, not a vendored
  // file or dependency manifest -- a PR repointing that pin at a fixed
  // checker without also touching a workflow file must still match.
  assert.deepEqual(
    resolveSelfReferentialTriggerFiles(
      'ephemeral-npx',
      'someone-else/adopter-repo',
    ),
    [
      '.github/idd/config.json',
      ADVISORY_CONVERGENCE_WORKFLOW_PATH,
      '.github/workflows/idd-advisory-convergence-comment.yml',
    ],
  );
});

test('self-referential-bootstrap-auto: a vendored-node adopter touching its own compiled .mjs checker is accepted (Codex + Copilot review, PR #2895)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          repositoryFullName: 'someone-else/adopter-repo',
        },
      },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: ['scripts/advisory-convergence.mjs'],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: 'someone-else/adopter-repo',
      helperRuntimeProfile: 'vendored-node',
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, true);
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: a package-manager adopter touching package.json is accepted (Codex + Copilot review, PR #2895)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          repositoryFullName: 'someone-else/adopter-repo',
        },
      },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: ['package.json'],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: 'someone-else/adopter-repo',
      helperRuntimeProfile: 'package-manager',
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, true);
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: a package-manager adopter whose only changed path is npm-shrinkwrap.json is accepted (issue #4724)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          repositoryFullName: 'someone-else/adopter-repo',
        },
      },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: ['npm-shrinkwrap.json'],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: 'someone-else/adopter-repo',
      helperRuntimeProfile: 'package-manager',
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, true);
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: the shrinkwrap trigger keeps the profile-specific allowlists (issue #4724)', () => {
  // Each row is one changed path under one helper-runtime profile. Only
  // the package-manager profile lists npm-shrinkwrap.json, so a
  // vendored-node adopter's shrinkwrap-only change stays rejected, and an
  // unrelated package-manager change (README.md) is rejected too.
  const matrix = [
    { profile: 'package-manager', path: 'package-lock.json', accepted: true },
    { profile: 'package-manager', path: 'npm-shrinkwrap.json', accepted: true },
    { profile: 'package-manager', path: 'README.md', accepted: false },
    { profile: 'vendored-node', path: 'npm-shrinkwrap.json', accepted: false },
  ];
  for (const row of matrix) {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        reviews: [],
        claimEvents: [claimComment()],
        comments: [
          {
            author: { login: BOT_LOGIN },
            body: autoWaiverBody(),
            createdAt: RECENT,
            lastEditedAt: null,
          },
        ],
        autoWaiverRunLookups: {
          [RUN_ID]: {
            ...acceptedRunLookup(),
            repositoryFullName: 'someone-else/adopter-repo',
          },
        },
        autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
        autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
        autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
        changedFilePaths: [row.path],
      }),
      baseOptions({
        headCommittedAt: RECENT,
        headObservedAt: RECENT,
        waiverMode: 'maintainer-authorized',
        waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
        repositoryFullName: 'someone-else/adopter-repo',
        helperRuntimeProfile: row.profile,
      }),
    );
    const label = `${row.profile} ${row.path}`;
    assert.equal(verdict.waiver.autoWaiverValid, row.accepted, label);
    assert.equal(verdict.ready, row.accepted, label);
  }
});

test("self-referential-bootstrap-auto: a non-origin repository touching this source repository's own .mts path is rejected (no cross-profile union, Codex + Copilot review, PR #2895)", () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: {
        [RUN_ID]: {
          ...acceptedRunLookup(),
          // Matches the run/repository the four trust conditions check --
          // isolating the allowlist check as the ONLY reason this is
          // rejected, not a coincidental repository mismatch too.
          repositoryFullName: 'someone-else/adopter-repo',
        },
      },
      // Only this source repository's own .mts path -- never a member of
      // a vendored-node adopter's profile-derived list.
      changedFilePaths: ['src/scripts/advisory-convergence.mts'],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: 'someone-else/adopter-repo',
      helperRuntimeProfile: 'vendored-node',
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: this source repository ignores its own configured package-manager profile and keeps its fixed .mts list (Codex + Copilot review, PR #2895)', () => {
  // This source repository's own `.github/idd/config.json` declares
  // `helperRuntime.profile: "package-manager"` for its IDD dependency,
  // but its OWN required check's trigger files are its `.mts` sources
  // regardless -- a package.json touch must never satisfy it.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      changedFilePaths: ['package.json'],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
      helperRuntimeProfile: 'package-manager',
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

// --- kurone-kito/idd-skill#2912: run-provenance binding -- closing the
// --- residual bearer-evidence gap #2657 round 16 tracked but did not
// --- close: the four run-level trust conditions above prove a marker
// --- cites SOME genuine run of the right shape, never that THAT run's
// --- own job actually posted THIS comment.

test('self-referential-bootstrap-auto: a genuine marker deleted after posting leaves a same-run-id forged sibling rejected, never the sole winner (kurone-kito/idd-skill#2912, round 2 P1: Codex + Copilot review, PR #2914)', () => {
  // The genuine marker's own comment id (`COMMENT_ID`) is what the
  // cited run's OWN trusted job execution recorded posting, via the
  // artifact-name-encoded `autoWaiverRunArtifactBindings` below -- that
  // record persists even after the comment itself is deleted (`issues:
  // write` permits deleting ANY comment, not only ones the deleting
  // token authored). `comments`/`autoWaiverRunIdCandidates` below model
  // the POST-DELETION state: only the forged sibling (`FORGED_COMMENT_ID`)
  // is still live, sharing the genuine marker's exact `createdAt` (an
  // attacker racing to post within the same second the genuine job
  // posts, then deleting it). The forged id was never, and can never be,
  // recorded in the trusted set -- no same-repository `pull_request`-
  // triggered workflow can write to a different run's own artifact list
  // -- so it is rejected regardless of how convincingly it otherwise
  // qualifies (right run shape, right job-success window, and -- round 3
  // -- even the identical body text/digest as the genuine marker).
  const FORGED_COMMENT_ID = '111222333';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          // The forged sibling -- the ONLY comment still live; the
          // genuine one has been deleted.
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: {
        [RUN_ID]: [
          {
            id: FORGED_COMMENT_ID,
            createdAt: RECENT,
            bodyDigest: acceptedBodyDigest(),
          },
        ],
      },
      // The trusted set still names the GENUINE (now-deleted) comment's
      // id -- the artifact the trusted job uploaded is immutable and
      // unaffected by the deletion.
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a genuine comment EDITED in place after posting is rejected even though its id and createdAt are unchanged (kurone-kito/idd-skill#2912, round 3 P1: Copilot review, PR #2914 round 2)', () => {
  // Round 2 closed comment DELETION (the genuine marker vanishes, a
  // forged sibling with a DIFFERENT id survives). This is the sibling
  // gap Copilot found in round 2's own fix: `issues: write` also
  // permits EDITING an existing comment's body in place, which
  // preserves that comment's `id` AND `createdAt` while replacing its
  // content. `COMMENT_ID`/`RECENT` here are the SAME id/timestamp the
  // trusted artifact binding (`acceptedTrustedBindings()`) names --
  // round 2's id-only check would have accepted this. The live body
  // has been rewritten (a different `agentId`, the one field no
  // classification/trust condition consumes -- see `autoWaiverBody`'s
  // own doc comment on that parameter for why: deliberately NOT
  // `claimId`/`headSha`/`reason`/`runId`, any of which would make this
  // marker fail an EARLIER, unrelated check first and no longer isolate
  // the digest mismatch this test exists to exercise), though, so its
  // digest no longer matches the trusted binding's `bodyDigest` (still
  // the ORIGINAL, genuine body's digest -- an artifact is immutable
  // once uploaded, so the trusted record itself cannot follow the
  // edit). `verifySelfReferentialBootstrapWaiverArtifactBinding` must
  // reject this on the digest mismatch alone.
  const editedBody = autoWaiverBody({ agentId: 'a-different-agent-id' });
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          // The SAME comment id/createdAt the genuine marker originally
          // posted with -- only the body has been rewritten in place.
          author: { login: BOT_LOGIN },
          body: editedBody,
          createdAt: RECENT,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: {
        [RUN_ID]: [
          {
            id: COMMENT_ID,
            createdAt: RECENT,
            bodyDigest: digestExternalCheckWaiverMarkerBody(editedBody),
          },
        ],
      },
      // The trusted set still names the digest of the ORIGINAL, genuine
      // body -- the artifact the trusted job uploaded immediately after
      // posting is immutable and cannot reflect a LATER edit.
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: two distinct candidates sharing the same run id and the same wall-clock second are rejected, never picking a winner (round-1 duplicate-run-id property, preserved under the round-2/3 artifact-binding mechanism)', () => {
  // A genuine marker and a forged sibling racing to land inside the
  // SAME execution window, timestamped to the SAME second -- ambiguous
  // for `verifySelfReferentialBootstrapWaiverArtifactBinding`'s own
  // createdAt correlation (it cannot tell which of the two live
  // candidates `entry` actually is), so both fail closed regardless of
  // which one's id happens to be trusted.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: {
        [RUN_ID]: [
          {
            id: COMMENT_ID,
            createdAt: RECENT,
            bodyDigest: acceptedBodyDigest(),
          },
          {
            id: '444555666',
            createdAt: RECENT,
            bodyDigest: acceptedBodyDigest(),
          },
        ],
      },
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a legitimate CI rerun (second genuine marker for the same run id, prior attempt now outside the latest window) still validates (kurone-kito/idd-skill#2912, C1 review finding #2)', () => {
  // `gh run rerun <run-id>` (this repository's own standard automated
  // recovery path, rerun-advisory-convergence.mts) re-executes every
  // job under the SAME run id -- including an already-succeeded
  // self-waiver job, which posts a second genuine marker AND uploads its
  // own artifact (the trusted set only ever grows across attempts, never
  // replaces). Attempt 1's own stale candidate (a different `createdAt`,
  // hours earlier) must not create any ambiguity for attempt 2's own
  // correlation -- `verifySelfReferentialBootstrapWaiverArtifactBinding`
  // only ever looks at candidates sharing `entry`'s EXACT `createdAt`.
  const STALE_ATTEMPT_1_COMMENT_ID = '100200300';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          // Attempt 2's genuine marker -- this is the one the consumer
          // is currently evaluating.
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      // The jobs API reflects only the latest (attempt 2) run: its own
      // post step succeeded in this window.
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: {
        [RUN_ID]: [
          // Attempt 1's own (now-stale) genuine marker, from hours
          // earlier -- structurally qualifies (same run id) but its
          // `createdAt` never matches attempt 2's, so it is simply
          // irrelevant to attempt 2's own correlation.
          {
            id: STALE_ATTEMPT_1_COMMENT_ID,
            createdAt: '2026-07-11T06:00:00Z',
            bodyDigest: acceptedBodyDigest(),
          },
          {
            id: COMMENT_ID,
            createdAt: RECENT,
            bodyDigest: acceptedBodyDigest(),
          },
        ],
      },
      // Both attempts' artifacts persist -- the trusted set grows,
      // never replaces.
      autoWaiverRunArtifactBindings: {
        [RUN_ID]: [
          { id: STALE_ATTEMPT_1_COMMENT_ID, bodyDigest: acceptedBodyDigest() },
          { id: COMMENT_ID, bodyDigest: acceptedBodyDigest() },
        ],
      },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, true);
  assert.equal(verdict.ready, true);
});

test('self-referential-bootstrap-auto: a marker citing a run whose self-waiver post step never succeeded is rejected (job-status evidence insufficient)', () => {
  // The cited run has the right path/head-sha/repository/event (every
  // pre-#2912 condition still passes), but its own
  // idd-advisory-convergence-self-waiver job's post step shows
  // `skipped`, not `success` -- proving this run's own job never
  // actually posted a marker, so whatever comment cites it must have
  // come from somewhere else.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: {
        [RUN_ID]: { ...acceptedRunJobLookup(), conclusion: 'skipped' },
      },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test("self-referential-bootstrap-auto: a marker created outside the cited run's post-step execution window is rejected (stale-run reuse)", () => {
  // The cited run's own post step genuinely succeeded at some point in
  // the past, but this specific comment's own `createdAt` falls hours
  // outside that step's `[startedAt, completedAt]` window -- exactly
  // the shape a forged marker minted long after the genuine run
  // finished (e.g. once the genuine marker has since expired) would
  // have, even though the run-level shape and job success both check
  // out.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: {
        [RUN_ID]: {
          conclusion: 'success',
          startedAt: '2026-07-01T00:00:00Z',
          completedAt: '2026-07-01T00:01:00Z',
        },
      },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: a run-jobs lookup error fails closed the same way a run lookup error does', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: { error: 'HTTP 404' } },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: acceptedTrustedBindings(),
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

test('self-referential-bootstrap-auto: an absent/empty artifact-trusted-id set fails closed (kurone-kito/idd-skill#2912, round 2)', () => {
  // Mirrors the run-jobs-lookup-error test above, for the THIRD lookup:
  // an artifact-list fetch failure (`collectFromGitHub` maps it to an
  // empty array, never an `{error}` entry -- an empty trusted set already
  // means "nothing trusted") must reject an otherwise fully-qualifying
  // marker, not silently skip the check.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      claimEvents: [claimComment()],
      comments: [
        {
          author: { login: BOT_LOGIN },
          body: autoWaiverBody(),
          createdAt: RECENT,
          lastEditedAt: null,
        },
      ],
      autoWaiverRunLookups: { [RUN_ID]: acceptedRunLookup() },
      autoWaiverRunJobLookups: { [RUN_ID]: acceptedRunJobLookup() },
      autoWaiverRunIdCandidates: acceptedRunIdCandidates(),
      autoWaiverRunArtifactBindings: { [RUN_ID]: [] },
      changedFilePaths: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
      repositoryFullName: REPO_FULL_NAME,
    }),
  );
  assert.equal(verdict.waiver.autoWaiverValid, false);
  assert.equal(verdict.ready, false);
});

// --- #1570 AC6: no code path this issue adds ever invokes `gh pr merge
// --- --admin` -- advisory-convergence.mts and this touched region of
// --- protocol-helpers.mts / pre-merge-readiness.mts are read-only evidence
// --- collectors by design (see each file's own module-header claim); this
// --- is a static assertion that they stay that way.
test('#1570 AC6: touched read-only helper sources never contain a `pr merge --admin` invocation', () => {
  // Matches the actual invocation shape (`pr merge` together with
  // `--admin` on the same line, in either order), not a bare `--admin`
  // substring or a bare `merge` + `--admin` pairing -- so prose that
  // mentions either token alone, or an unrelated command that happens to
  // use both words, cannot false-positive this guard. Tightened twice
  // per Copilot's #1570 findings on PR #1646 (first: bare substring;
  // second: bare `merge`/`--admin` pairing without requiring `pr merge`).
  const forbiddenInvocation =
    /\bpr\s+merge\b[^\n]*--admin\b|--admin\b[^\n]*\bpr\s+merge\b/i;
  const readFile = (path: string) =>
    readFileSync(new URL(path, import.meta.url), 'utf8');
  for (const path of [
    '../src/scripts/advisory-convergence.mts',
    '../src/scripts/pre-merge-readiness.mts',
    '../src/scripts/rerun-advisory-convergence.mts',
  ]) {
    const source = readFile(path);
    assert.ok(
      !forbiddenInvocation.test(source),
      `${path} must not invoke gh pr merge --admin`,
    );
  }
});

// --- pickResolvingClaimEvents (pure helper; #1347 regression) ---------------
// --- #1347: the collaborator-marker-trust fix in #1344 threaded
// --- `trustedMarkerLogins` into claim-issue disambiguation using a set
// --- resolved from ONLY the already-picked candidate's comments -- circular,
// --- since a lone candidate whose claim-establishing marker is authored by a
// --- collaborator-only-trusted login would never register as "active" for
// --- the presence check to pick it in the first place. This section proves
// --- the fix: `collectFromGitHub` now resolves `trustedMarkerLogins` from
// --- ALL candidates' comments before calling this function, so the
// --- disambiguation itself sees the fully-resolved set.

test('pickResolvingClaimEvents: a lone candidate trusted only via collaborator-marker trust resolves correctly (the #1347 regression)', () => {
  const COLLABORATOR = 'collab-write-user';
  const collaboratorClaim = [
    {
      author: { login: COLLABORATOR },
      body: `<!-- claimed-by: ${AGENT_ID} ${CLAIM_ID} supersedes: none ${OLD} branch: issue/1234-test -->\n\n_${AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
      createdAt: OLD,
      lastEditedAt: null,
    },
  ];

  // Without COLLABORATOR in trustedMarkerLogins: the claim-establishing
  // marker's author fails idd-claim rule 2 (untrusted author), so
  // activeClaimPresent is false and the sole candidate is discarded.
  assert.deepEqual(
    pickResolvingClaimEvents([collaboratorClaim], [TRUSTED], false),
    [],
  );

  // With COLLABORATOR folded in (what collectFromGitHub's fixed ordering
  // now guarantees -- resolved from ALL candidates' comments before this
  // call, not just the one this call ends up picking): the same candidate
  // now resolves correctly.
  assert.deepEqual(
    pickResolvingClaimEvents(
      [collaboratorClaim],
      [TRUSTED, COLLABORATOR],
      false,
    ),
    collaboratorClaim,
  );
});

test('pickResolvingClaimEvents: an explicit candidate (--claim-issue) is returned unconditionally, bypassing disambiguation', () => {
  const untrustedOnlyClaim = [
    {
      author: { login: 'nobody-trusted' },
      body: `<!-- claimed-by: ${AGENT_ID} ${CLAIM_ID} supersedes: none ${OLD} branch: issue/1234-test -->\n\n_${AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
      createdAt: OLD,
    },
  ];
  // isExplicit: true skips the presence check entirely -- matches the
  // pre-#1344 behavior of the original resolveClaimEvents's `if
  // (explicitIssueNumber) { return fetchClaimComments(...); }` early return.
  assert.deepEqual(
    pickResolvingClaimEvents([untrustedOnlyClaim], [TRUSTED], true),
    untrustedOnlyClaim,
  );
});

test('pickResolvingClaimEvents: zero or multiple resolving candidates still fail closed to [] (unchanged from pre-#1344/#1347 behavior)', () => {
  const claimA = [claimComment('claim-a')];
  const claimB = [claimComment('claim-b')];
  const noClaim = [
    { author: { login: TRUSTED }, body: 'just a comment', createdAt: OLD },
  ];

  // Zero resolving candidates.
  assert.deepEqual(pickResolvingClaimEvents([noClaim], [TRUSTED], false), []);
  // Multiple resolving candidates -- ambiguous, fails closed.
  assert.deepEqual(
    pickResolvingClaimEvents([claimA, claimB], [TRUSTED], false),
    [],
  );
  // Exactly one resolving candidate among several -- picks it.
  assert.deepEqual(
    pickResolvingClaimEvents([noClaim, claimA], [TRUSTED], false),
    claimA,
  );
});

// #3270: WG_OLD_CLAIM is created at 2026-05-12T09:00:00Z; the takeover
// lands 19h later (2026-05-13T04:00:00Z) -- inside an 18h configured
// staleAge, not stale under the old hardcoded 24h. The candidate's own
// `unclaimed-by` (for the TAKEOVER claim-id) immediately follows. Whether
// that release actually clears `activeClaimPresent` depends on the takeover
// having activated first (idd-claim's unclaimed-by rule 5: it releases only
// the CURRENT active claim's exact agent-id/claim-id) -- so this is the
// #1310-window regression for `filterResolvingClaimCandidates` (exercised
// here via the exported `pickResolvingClaimEvents`, which delegates to it):
// with the fix (an 18h `staleAgeMs`), the takeover activates, its own
// unclaimed-by then correctly releases it, and NO candidate resolves.
// Without the fix (staleAgeMs omitted, the old hardcoded 24h default), the
// takeover never activates, the stale old claim stays "active" instead, and
// its unmatched `unclaimed-by` is ignored -- so the (wrong) old claim still
// resolves as present.
test('pickResolvingClaimEvents (#3270): a takeover inside a configured 18h staleAge, followed by its own unclaimed-by, yields no resolving candidate', () => {
  const takeoverClaimId = 'claim-20260513T040000Z-337-new';
  const candidate = [
    {
      author: { login: TRUSTED },
      body: `<!-- claimed-by: ${AGENT_ID} claim-20260512T090000Z-337-old supersedes: none 2026-05-12T09:00:00Z branch: issue/337-feat -->\n\n_${AGENT_ID}: issue claim — IDD automation marker._`,
      createdAt: '2026-05-12T09:00:00Z',
      lastEditedAt: null,
    },
    {
      author: { login: TRUSTED },
      body: `<!-- claimed-by: ${AGENT_ID} ${takeoverClaimId} supersedes: claim-20260512T090000Z-337-old 2026-05-13T04:00:00Z branch: issue/337-feat -->\n\n_${AGENT_ID}: issue claim — IDD automation marker._`,
      createdAt: '2026-05-13T04:00:00Z',
      lastEditedAt: null,
    },
    {
      author: { login: TRUSTED },
      body: `<!-- unclaimed-by: ${AGENT_ID} ${takeoverClaimId} 2026-05-13T04:05:00Z -->\n\n_${AGENT_ID}: issue claim released — IDD automation marker._`,
      createdAt: '2026-05-13T04:05:00Z',
      lastEditedAt: null,
    },
  ];

  assert.deepEqual(
    pickResolvingClaimEvents(
      [candidate],
      [TRUSTED],
      false,
      18 * 60 * 60 * 1000,
    ),
    [],
  );
  // Without the fix (staleAgeMs omitted -> the primitive's own hardcoded
  // 24h default), the takeover never activates, so the stale old claim
  // stays wrongly "active" and the whole candidate still resolves.
  assert.deepEqual(
    pickResolvingClaimEvents([candidate], [TRUSTED], false),
    candidate,
  );
});

// --- classifyCopilotAuthoredThreadIds (pure helper) -------------------------

test('classifyCopilotAuthoredThreadIds: a thread counts only when its ORIGINATING comment is bot-authored', () => {
  const ids = classifyCopilotAuthoredThreadIds(
    [
      {
        id: 'A',
        comments: {
          nodes: [
            { author: { login: COPILOT_LOGIN }, createdAt: OLD },
            { author: { login: TRUSTED }, createdAt: RECENT },
          ],
        },
      },
      {
        id: 'B',
        comments: {
          nodes: [
            { author: { login: TRUSTED }, createdAt: OLD },
            { author: { login: COPILOT_LOGIN }, createdAt: RECENT },
          ],
        },
      },
      { id: 'C', comments: { nodes: [] } },
    ],
    'copilot',
  );
  assert.deepEqual([...ids].sort(), ['A']);
});

test('classifyCopilotAuthoredThreadIds: #1686 -- a login-matching author is excluded when __typename proves it is not a Bot', () => {
  const ids = classifyCopilotAuthoredThreadIds(
    [
      {
        id: 'A',
        comments: {
          nodes: [
            {
              author: { login: COPILOT_LOGIN, __typename: 'User' },
              createdAt: OLD,
            },
          ],
        },
      },
      {
        id: 'B',
        comments: {
          nodes: [
            {
              author: { login: COPILOT_LOGIN, __typename: 'Bot' },
              createdAt: OLD,
            },
          ],
        },
      },
      {
        id: 'C',
        comments: {
          // No __typename on the payload at all: treated as unknown, not a
          // rejection -- preserves every pre-#1686 fixture/caller.
          nodes: [{ author: { login: COPILOT_LOGIN }, createdAt: OLD }],
        },
      },
    ],
    'copilot',
  );
  assert.deepEqual([...ids].sort(), ['B', 'C']);
});

test('#1686: Clause 1 rejects a login-matching review whose __typename proves it is not a Bot', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ author: { login: COPILOT_LOGIN, __typename: 'User' } }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.found, false);
  assert.equal(verdict.pending, true);
});

test('#1686: Clause 1 still accepts a login-matching review whose __typename is Bot or absent', () => {
  const withBotTypename = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ author: { login: COPILOT_LOGIN, __typename: 'Bot' } }),
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(withBotTypename);
  assert.equal(withBotTypename.converged, true);

  const withoutTypename = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions(),
  );
  assertValidVerdict(withoutTypename);
  assert.equal(withoutTypename.converged, true);
});

// --- classifyClaimCandidateAmbiguity (#1686 path 2) -------------------------

test('classifyClaimCandidateAmbiguity: false when zero or exactly one candidate resolves', () => {
  const noClaim = [
    { author: { login: TRUSTED }, body: 'not a claim', createdAt: OLD },
  ];
  const claimA = [claimComment('claim-a')];
  assert.equal(
    classifyClaimCandidateAmbiguity([noClaim], [TRUSTED], false),
    false,
  );
  assert.equal(
    classifyClaimCandidateAmbiguity([claimA], [TRUSTED], false),
    false,
  );
  assert.equal(
    classifyClaimCandidateAmbiguity([noClaim, claimA], [TRUSTED], false),
    false,
  );
});

test('classifyClaimCandidateAmbiguity: true when two or more candidates each resolve an active claim', () => {
  const claimA = [claimComment('claim-a')];
  const claimB = [claimComment('claim-b')];
  assert.equal(
    classifyClaimCandidateAmbiguity([claimA, claimB], [TRUSTED], false),
    true,
  );
});

test('classifyClaimCandidateAmbiguity: an explicit candidate (--claim-issue) is never ambiguous', () => {
  const claimA = [claimComment('claim-a')];
  const claimB = [claimComment('claim-b')];
  assert.equal(
    classifyClaimCandidateAmbiguity([claimA, claimB], [TRUSTED], true),
    false,
  );
});

// --- hasTrustedClaimMarkerHistory (#1686 path 4) ----------------------------

test('hasTrustedClaimMarkerHistory: false when no candidate ever carried a trusted claim marker', () => {
  assert.equal(hasTrustedClaimMarkerHistory([], [TRUSTED]), false);
  assert.equal(
    hasTrustedClaimMarkerHistory(
      [
        [
          {
            author: { login: TRUSTED },
            body: 'just a comment',
            createdAt: OLD,
          },
        ],
      ],
      [TRUSTED],
    ),
    false,
  );
});

test('hasTrustedClaimMarkerHistory: false when the only claim marker is from an untrusted author', () => {
  assert.equal(
    hasTrustedClaimMarkerHistory(
      [[{ ...claimComment(), author: { login: 'random-account' } }]],
      [TRUSTED],
    ),
    false,
  );
});

test('hasTrustedClaimMarkerHistory: true for a still-active trusted claim (the ordinary case)', () => {
  assert.equal(
    hasTrustedClaimMarkerHistory([[claimComment()]], [TRUSTED]),
    true,
  );
});

test('hasTrustedClaimMarkerHistory: ignores an edited trusted claim marker', () => {
  assert.equal(
    hasTrustedClaimMarkerHistory(
      [[{ ...claimComment(), lastEditedAt: RECENT }]],
      [TRUSTED],
    ),
    false,
  );
});

test('hasTrustedClaimMarkerHistory: true for a STALE trusted claim -- a claimed-by marker well past staleAge with no active claim resolving', () => {
  // Ground truth for path 4: `resolveActiveClaim` never expires a claim by
  // elapsed time alone (see this function's own doc comment) -- the
  // concrete way `activeClaimPresent` becomes false while history exists is
  // an explicit release. This fixture is exactly that shape: an old
  // `claimed-by` (`OLD`, well past the 24h staleAge default relative to
  // `NOW`) followed by a trusted `unclaimed-by` release for the SAME
  // agent/claim -- `summarizeClaimValidation` resolves no active claim, but
  // the claim marker history is unambiguously real.
  const claimId = 'stale-claim-1';
  const agentId = 'claude-test';
  const released = [
    claimComment(claimId),
    {
      author: { login: TRUSTED },
      body: `<!-- unclaimed-by: ${agentId} ${claimId} ${RECENT} -->\n\n_${agentId}: issue claim released — IDD automation marker. Do not edit._`,
      createdAt: RECENT,
      lastEditedAt: null,
    },
  ];
  assert.equal(
    summarizeClaimValidation(released, { trustedMarkerLogins: [TRUSTED] })
      .activeClaimPresent,
    false,
  );
  assert.equal(hasTrustedClaimMarkerHistory([released], [TRUSTED]), true);
});

// --- resolveClaimEvidence (idd-skill#1810: collectFromGitHub's call-site
// wiring, not just the three helpers above in isolation) --------------------
//
// #1810's audit found that `pickResolvingClaimEvents`,
// `classifyClaimCandidateAmbiguity`, and `hasTrustedClaimMarkerHistory` each
// have direct unit tests (above), and `computeAdvisoryConvergenceVerdict`'s
// own `indeterminate` handling is directly tested too (the "idd-claimed
// scope" tests earlier in this file) -- but nothing proved the real
// `collectFromGitHub` call site actually COMPUTES and FORWARDS the two
// #1686 fields from raw claim-candidate data, as opposed to those fields
// silently defaulting to `false` (the exact fail-open #1686 exists to
// close). `resolveClaimEvidence` is the extracted, directly-testable form of
// that call site's wiring; the tests below exercise it with the same
// realistic candidate shapes `classifyClaimCandidateAmbiguity` (path 2) and
// `hasTrustedClaimMarkerHistory` (path 4) use above, then -- unlike the
// "idd-claimed scope" tests earlier, which hand-supply
// `claimCandidateAmbiguous`/`claimMarkerHistoryPresent` as booleans -- feed
// `resolveClaimEvidence`'s own COMPUTED output straight into
// `computeAdvisoryConvergenceVerdict`, proving the end-to-end wire.

test('resolveClaimEvidence: happy path -- a lone candidate resolves cleanly, unambiguous', () => {
  const claimA = [claimComment('claim-a')];
  // `claimMarkerHistoryPresent` is `true` here too -- a resolving active
  // claim always carries a trusted `claimed-by` marker, so the two are not
  // mutually exclusive (see `AdvisoryConvergenceInputs.claimCandidateAmbiguous`'s
  // doc comment); `claimCandidateAmbiguous: false` is what actually
  // distinguishes this happy path from #1686 path 2 below.
  assert.deepEqual(resolveClaimEvidence([claimA], [TRUSTED], false), {
    claimEvents: claimA,
    claimCandidateAmbiguous: false,
    claimMarkerHistoryPresent: true,
  });
});

test('resolveClaimEvidence: an edited-only claim marker is not claim history', () => {
  const editedClaim = { ...claimComment(), lastEditedAt: RECENT };
  assert.deepEqual(resolveClaimEvidence([[editedClaim]], [TRUSTED], false), {
    claimEvents: [],
    claimCandidateAmbiguous: false,
    claimMarkerHistoryPresent: false,
  });
});

test('resolveClaimEvidence: reproduces #1686 path 2 -- two candidates each independently resolve an active claim', () => {
  const claimA = [claimComment('claim-a')];
  const claimB = [claimComment('claim-b')];
  assert.deepEqual(resolveClaimEvidence([claimA, claimB], [TRUSTED], false), {
    claimEvents: [],
    claimCandidateAmbiguous: true,
    claimMarkerHistoryPresent: true,
  });
});

test('resolveClaimEvidence: reproduces #1686 path 4 -- a stale/released trusted claim marker with no currently active claim', () => {
  // Same fixture shape as the `hasTrustedClaimMarkerHistory` STALE test
  // above: an old `claimed-by` followed by a trusted `unclaimed-by` release
  // for the same agent/claim, so `activeClaimPresent` is false but genuine
  // claim history exists.
  const claimId = 'stale-claim-resolve-1';
  const agentId = 'claude-test';
  const released = [
    claimComment(claimId),
    {
      author: { login: TRUSTED },
      body: `<!-- unclaimed-by: ${agentId} ${claimId} ${RECENT} -->\n\n_${agentId}: issue claim released — IDD automation marker. Do not edit._`,
      createdAt: RECENT,
      lastEditedAt: null,
    },
  ];
  assert.deepEqual(resolveClaimEvidence([released], [TRUSTED], false), {
    claimEvents: [],
    claimCandidateAmbiguous: false,
    claimMarkerHistoryPresent: true,
  });
});

test('resolveClaimEvidence: an explicit --claim-issue candidate is returned unconditionally, never ambiguous', () => {
  const untrustedOnlyClaim = [
    {
      author: { login: 'nobody-trusted' },
      body: `<!-- claimed-by: ${AGENT_ID} ${CLAIM_ID} supersedes: none ${OLD} branch: issue/1234-test -->\n\n_${AGENT_ID}: issue claim — IDD automation marker. Do not edit._`,
      createdAt: OLD,
    },
  ];
  assert.deepEqual(
    resolveClaimEvidence([untrustedOnlyClaim], [TRUSTED], true),
    {
      claimEvents: untrustedOnlyClaim,
      claimCandidateAmbiguous: false,
      claimMarkerHistoryPresent: false,
    },
  );
});

test('resolveClaimEvidence end-to-end: its COMPUTED path-2 output (not hand-supplied booleans) drives computeAdvisoryConvergenceVerdict to indeterminate', () => {
  const claimA = [claimComment('claim-a')];
  const claimB = [claimComment('claim-b')];
  const evidence = resolveClaimEvidence([claimA, claimB], [TRUSTED], false);
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: evidence.claimEvents,
      claimCandidateAmbiguous: evidence.claimCandidateAmbiguous,
      claimMarkerHistoryPresent: evidence.claimMarkerHistoryPresent,
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'indeterminate',
    reason: 'idd-claimed-multiple-resolving-claim-candidates',
  });
  assert.equal(verdict.ready, false);
});

test('resolveClaimEvidence end-to-end: its COMPUTED path-4 output (not hand-supplied booleans) drives computeAdvisoryConvergenceVerdict to indeterminate', () => {
  const claimId = 'stale-claim-e2e-1';
  const agentId = 'claude-test';
  const released = [
    claimComment(claimId),
    {
      author: { login: TRUSTED },
      body: `<!-- unclaimed-by: ${agentId} ${claimId} ${RECENT} -->\n\n_${agentId}: issue claim released — IDD automation marker. Do not edit._`,
      createdAt: RECENT,
      lastEditedAt: null,
    },
  ];
  const evidence = resolveClaimEvidence([released], [TRUSTED], false);
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview()],
      claimEvents: evidence.claimEvents,
      claimCandidateAmbiguous: evidence.claimCandidateAmbiguous,
      claimMarkerHistoryPresent: evidence.claimMarkerHistoryPresent,
    }),
    baseOptions({
      convergenceScope: 'idd-claimed',
      prHeadRefName: 'issue/1234-test',
    }),
  );
  assertValidVerdict(verdict);
  assert.deepEqual(verdict.applicability, {
    scope: 'idd-claimed',
    status: 'indeterminate',
    reason: 'idd-claimed-claim-history-without-active-claim',
  });
  assert.equal(verdict.ready, false);
});

test('collectFromGitHub sources claimEvents/claimCandidateAmbiguous/claimMarkerHistoryPresent from resolveClaimEvidence (idd-skill#1810: pins the call-site forwarding shape)', () => {
  // A lightweight structural pin, in the same spirit as this file's existing
  // `forbiddenInvocation` source-text check: `resolveClaimEvidence` itself
  // is proven correct above, so the one remaining risk at the real call
  // site is someone re-inlining separate calls (or dropping the forward)
  // instead of destructuring this single delegated call -- a regression
  // that would otherwise have no test coverage at all, matching #1810's own
  // "cover the call site, not just the extracted helper" framing.
  const source = readFileSync(
    new URL('../src/scripts/advisory-convergence.mts', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /const \{ claimEvents, claimCandidateAmbiguous, claimMarkerHistoryPresent \} =\s*\n?\s*resolveClaimEvidence\(/,
  );
});

test('collectFromGitHub sources prAuthorIsBot/exemptBotAuthoredPrs into the returned inputs/options (#1906: pins the call-site forwarding shape)', () => {
  // Same "pin the call site" spirit as the #1810 test above: the computed
  // `prAuthorIsBot` and `exemptBotAuthoredPrs` values are only useful if
  // they actually reach the returned `inputs`/`options` objects a future
  // refactor could otherwise silently drop, with no other test coverage.
  const source = readFileSync(
    new URL('../src/scripts/advisory-convergence.mts', import.meta.url),
    'utf8',
  );
  assert.match(source, /inputs:\s*\{[^}]*\bprAuthorIsBot,[^}]*\}/s);
  assert.match(source, /options:\s*\{[^}]*\bexemptBotAuthoredPrs,[^}]*\}/s);
});

test('collectFromGitHub sources reviewPolicy into the returned options (#2137: pins the call-site forwarding shape)', () => {
  const source = readFileSync(
    new URL('../src/scripts/advisory-convergence.mts', import.meta.url),
    'utf8',
  );
  assert.match(source, /options:\s*\{[^}]*\breviewPolicy,[^}]*\}/s);
});

test('collectFromGitHub forwards the normalized triageRecord mode into options', () => {
  const source = readFileSync(
    new URL('../src/scripts/advisory-convergence.mts', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /export function collectFromGitHub\([\s\S]*?options:\s*\{[\s\S]*?\btriageRecord:\s*policy\.critiqueLoop\.triageRecord,/,
  );
});

test('collectFromGitHub resolves the provider-outage declaration at the SAME injected now the returned verdict uses (#2353, Codex review on PR #2370)', () => {
  // Same "pin the call site" spirit as the #1810/#1906/#2137 tests above:
  // `resolveProviderOutageDeclaration` must read the resolved `resolvedNow`
  // variable (which also becomes `options.now`), never a second,
  // independently-computed wall-clock `new Date()` -- a `--now`-overridden
  // invocation must evaluate declaration validity at that SAME instant,
  // not the real clock, matching every other deadline/waiver/terminal
  // computation in this same verdict.
  const source = readFileSync(
    new URL('../src/scripts/advisory-convergence.mts', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /resolveProviderOutageDeclaration\(\{[^}]*now:\s*new Date\(resolvedNow\),?[^}]*\}\)/s,
  );
  assert.match(source, /options:\s*\{\s*now:\s*resolvedNow,/);
});

test('collectFromGitHub selects, fetches, and attaches userContentEdits history before threads reaches inputs.threads (#3269: pins the call-site forwarding shape)', () => {
  // Same "pin the call site" spirit as the #1810/#1906/#2137/#2353 tests
  // above: the enrichment pipeline is proven correct in isolation
  // (protocol-helpers.mts's own selectAdvisoryThreadCommentIdsEditedAfterDisposition
  // / attachReviewThreadCommentEditHistories tests, plus
  // pre-merge-readiness.mts's two dedicated fake-port tests for its own
  // identical wiring), so the one remaining risk at THIS real call site
  // is someone re-inlining `baseThreads` directly into `inputs.threads`
  // (dropping the enrichment silently) or using a candidate-selection
  // predicate that disagrees with this gate's own `iddAgentLogins:
  // trustedMarkerLogins` convention just below.
  const source = readFileSync(
    new URL('../src/scripts/advisory-convergence.mts', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /selectAdvisoryThreadCommentIdsEditedAfterDisposition\(baseThreads, \{\s*isDispositionAuthor: \(login\) => trustedMarkerLoginSet\.has\(login\),\s*advisoryBotLogins,\s*\}\);/,
  );
  assert.match(
    source,
    /try \{\s*editHistories = port\.getReviewThreadCommentUserContentEdits\(/,
  );
  assert.match(
    source,
    /const threads = attachReviewThreadCommentEditHistories\(\s*baseThreads,\s*editHistories,\s*\)/,
  );
  assert.match(source, /inputs:\s*\{[^}]*\bthreads,[^}]*\}/s);
});

// --- parseArgs ---------------------------------------------------------------

test('parseArgs: parses --pr, --assert, and --claim-issue', () => {
  const args = parseArgs([
    '--pr',
    '42',
    '--claim-issue',
    '7',
    '--assert',
    '--trusted-marker-logins',
    'a,b',
  ]);
  assert.equal(args.prNumber, 42);
  assert.equal(args.claimIssueNumber, 7);
  assert.equal(args.assert, true);
  assert.equal(args.trustedMarkerLogins, 'a,b');
  assert.equal(args.help, false);
});

test('parseArgs: an invalid --pr resolves to null (fails closed at the caller)', () => {
  const args = parseArgs(['--pr', 'not-a-number']);
  assert.equal(args.prNumber, null);
});

test('parseArgs: --help is recognized without requiring --pr', () => {
  const args = parseArgs(['--help']);
  assert.equal(args.help, true);
});

test('parseArgs: rejects an unknown flag', () => {
  assert.throws(() => parseArgs(['--bogus']));
});

test('parseArgs: a flag-shaped value throws instead of being swallowed (#1450 acceptance criterion)', () => {
  // The issue's flagship example: --pr 5 --owner --assert must throw
  // instead of assigning owner='--assert' and silently leaving
  // assert=false (the gate would otherwise silently downgrade from
  // "exit non-zero unless ready" to report-only exit 0).
  assert.throws(() => parseArgs(['--pr', '5', '--owner', '--assert']));
});

// --- runAdvisoryConvergence (--assert exit-code contract, DI pattern) -------

function depsFor(
  inputs: AdvisoryConvergenceInputs,
  options: AdvisoryConvergenceOptions,
): AdvisoryConvergenceDeps {
  return { collect: () => ({ inputs, options }) };
}

test('runAdvisoryConvergence: --assert exits 0 when the verdict is ready', () => {
  const deps = depsFor(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions(),
  );
  const { verdict, exitCode, help } = runAdvisoryConvergence(
    ['--pr', '1234', '--assert'],
    deps,
  );
  assert.equal(help, false);
  assert.equal(verdict?.ready, true);
  assert.equal(exitCode, 0);
});

test('runAdvisoryConvergence: --assert exits non-zero when the verdict is not ready', () => {
  const deps = depsFor(baseInputs({ reviews: [] }), baseOptions());
  const { verdict, exitCode } = runAdvisoryConvergence(
    ['--pr', '1234', '--assert'],
    deps,
  );
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 1);
});

test('runAdvisoryConvergence: without --assert always exits 0 regardless of the verdict', () => {
  const deps = depsFor(baseInputs({ reviews: [] }), baseOptions());
  const { verdict, exitCode } = runAdvisoryConvergence(['--pr', '1234'], deps);
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 0);
});

test('runAdvisoryConvergence carries triageRecord to the verdict and stderr formatter without widening its schema', () => {
  const result = runAdvisoryConvergence(
    ['--pr', '42', '--assert'],
    depsFor(
      baseInputs({ prNumber: 42, reviews: [copilotReview({ itemCount: 2 })] }),
      baseOptions({ triageRecord: 'record' }),
    ),
  );
  assert.equal(result.triageRecord, 'record');
  assert.ok(result.verdict);
  assertValidVerdict(result.verdict);
  const action = result.verdict.nextActions.find(
    (item) =>
      item.token ===
      ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_POSTED_ITEMS,
  );
  assert.ok(action);

  let stdout = '';
  let stderr = '';
  writeAdvisoryConvergenceCliOutput(result.verdict, {
    emitGuidance: true,
    triageRecord: result.triageRecord,
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
  });
  const parsed = JSON.parse(stdout) as AdvisoryConvergenceVerdict;
  assert.deepEqual(parsed.nextActions, result.verdict.nextActions);
  assert.ok(stderr.includes(action.pointer));
  assert.match(stderr, /--tier from low, medium, or high/);
  assert.match(stderr, /--urgency from very-low, low, medium, or high/);
});

test('runAdvisoryConvergence: --help short-circuits before collecting any evidence', () => {
  let called = false;
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      called = true;
      return { inputs: baseInputs(), options: baseOptions() };
    },
  };
  const { help, exitCode } = runAdvisoryConvergence(['--help'], deps);
  assert.equal(help, true);
  assert.equal(exitCode, 0);
  assert.equal(called, false);
});

test('runAdvisoryConvergence: missing --pr throws before any collection happens', () => {
  let called = false;
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      called = true;
      return { inputs: baseInputs(), options: baseOptions() };
    },
  };
  assert.throws(() => runAdvisoryConvergence([], deps));
  assert.equal(called, false);
});

// --- #3541: --now CLI-boundary normalization --------------------------------

test('runAdvisoryConvergence: an offset --now reaches the pure verdict computation already normalized to UTC', () => {
  let receivedNow: string | undefined;
  const deps: AdvisoryConvergenceDeps = {
    collect: (args) => {
      receivedNow = args.now;
      return { inputs: baseInputs(), options: baseOptions() };
    },
  };
  const result = runAdvisoryConvergence(
    ['--pr', '1234', '--now', '2026-09-27T02:20:20+09:00'],
    deps,
  );
  assert.equal(receivedNow, '2026-09-26T17:20:20Z');
  assert.equal(result.nowFlagError, undefined);
});

test('runAdvisoryConvergence: a malformed --now returns a one-line usage error instead of throwing, without collecting any evidence', () => {
  let called = false;
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      called = true;
      return { inputs: baseInputs(), options: baseOptions() };
    },
  };
  const result = runAdvisoryConvergence(
    ['--pr', '1234', '--now', 'Sep 27 2026'],
    deps,
  );
  assert.doesNotThrow(() =>
    runAdvisoryConvergence(['--pr', '1234', '--now', 'Sep 27 2026'], deps),
  );
  assert.equal(called, false);
  assert.equal(result.verdict, null);
  assert.equal(result.exitCode, 1);
  assert.equal(result.nowFlagError, NOW_FLAG_USAGE_MESSAGE);
});

// #3551 Codex review: with IDD_HELPER_ERROR_ENVELOPE=1, a malformed --now
// must classify as a usage error (kind "usage"), not a genuine convergence
// failure (kind "gate") -- a caller that distinguishes the two could
// otherwise retry a usage mistake indefinitely.
test('bin/idd-advisory-convergence.mjs: a malformed --now classifies as a usage error under the opt-in error envelope', () => {
  const result = spawnHelperBinWithEnvelope('idd-advisory-convergence.mjs', [
    '--pr',
    '1',
    '--now',
    'Sep 27 2026',
  ]);
  assert.equal(result.status, 1, JSON.stringify(result));
  assert.ok(result.envelope, JSON.stringify(result));
  assert.equal(result.envelope?.kind, 'usage');
  assert.equal(result.envelope?.exitCode, 1);
});

// --- isSoleCopilotNotReviewedYetReason / runAdvisoryConvergenceWithPoll ----
// (#2015: bounded poll for the "not reviewed yet" race only)

test('isSoleCopilotNotReviewedYetReason: true when the bot has never reviewed and that is the only reason', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [] }),
    baseOptions(),
  );
  assert.equal(verdict.pending, true);
  assert.equal(verdict.review.found, false);
  assert.deepEqual(verdict.reasons, [
    'copilot has not reviewed this pull request yet',
  ]);
  assert.equal(isSoleCopilotNotReviewedYetReason(verdict), true);
});

test('isSoleCopilotNotReviewedYetReason: false when the verdict is already ready', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions(),
  );
  assert.equal(verdict.ready, true);
  assert.equal(isSoleCopilotNotReviewedYetReason(verdict), false);
});

test('isSoleCopilotNotReviewedYetReason: false when the bot reviewed an older commit (different reason string)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
    baseOptions(),
  );
  assert.equal(verdict.pending, true);
  assert.equal(verdict.review.found, true);
  assert.equal(isSoleCopilotNotReviewedYetReason(verdict), false);
});

test('isSoleCopilotNotReviewedYetReason: false when an unrelated blocking reason accompanies the pending one', () => {
  // Zero reviews (pending, review.found === false) BUT the deadline has
  // already passed with no valid waiver, which appends its own reason
  // alongside the pending one -- reasons.length > 1, so this must not poll.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [] }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'disabled',
    }),
  );
  assert.equal(verdict.pending, true);
  assert.equal(verdict.review.found, false);
  assert.ok(verdict.reasons.length > 1);
  assert.equal(isSoleCopilotNotReviewedYetReason(verdict), false);
});

function pollDepsFor(
  inputsSequence: AdvisoryConvergenceInputs[],
  options: AdvisoryConvergenceOptions,
): { deps: AdvisoryConvergenceDeps; collectCalls: () => number } {
  let index = 0;
  let calls = 0;
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      calls += 1;
      const inputs = inputsSequence[Math.min(index, inputsSequence.length - 1)];
      if (index < inputsSequence.length - 1) index += 1;
      return { inputs, options };
    },
  };
  return { deps, collectCalls: () => calls };
}

// A combined fake sleep + fake clock: `sleep` advances the SAME virtual
// `now()` it is paired with, so `runAdvisoryConvergenceWithPoll`'s
// wall-clock deadline (`now() + maxWaitMs`) advances deterministically and
// instantly instead of requiring real elapsed time. Faking `sleep` alone
// (leaving `now` as the real `Date.now`) would hang the test for up to the
// real `maxWaitMs`, since a real clock barely advances between near-instant
// fake-sleep iterations.
function fakeClock(startAt = 0): {
  sleep: (ms: number) => void;
  now: () => number;
  calls: () => number;
  sleptMs: () => number[];
} {
  let time = startAt;
  const sleptMs: number[] = [];
  return {
    sleep: (ms: number) => {
      sleptMs.push(ms);
      time += ms;
    },
    now: () => time,
    calls: () => sleptMs.length,
    sleptMs: () => [...sleptMs],
  };
}

test('runAdvisoryConvergenceWithPoll: review landing within the window resolves without exhausting it', () => {
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({ reviews: [] }),
      baseInputs({ reviews: [] }),
      baseInputs({ reviews: [copilotReview()] }),
    ],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 60_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(verdict?.ready, true);
  assert.equal(exitCode, 0);
  // 3 collect() calls total (1 initial + 2 poll re-checks); the loop must
  // stop as soon as the review lands, well short of the 8-attempt max-wait
  // budget (60_000 / 7_500 ~= 8).
  assert.equal(collectCalls(), 3);
  assert.equal(calls(), 2);
});

test('runAdvisoryConvergenceWithPoll: review never landing still fails with the existing reason string after the window', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const { sleep, now, calls, sleptMs } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(verdict?.ready, false);
  assert.deepEqual(verdict?.reasons, [
    'copilot has not reviewed this pull request yet',
  ]);
  assert.equal(exitCode, 1);
  // 3 sleeps (7_500, 7_500, then capped to the remaining 5_000) but only 2
  // in-loop re-checks (collectCalls() == 3 == 1 initial + 2): the 3rd sleep
  // consumes the entire remaining budget, so the guard added in #2023
  // review round 2 (Codex/Copilot: "avoid launching a recheck after the
  // remaining budget is consumed") skips the re-check that would otherwise
  // start exactly AT the deadline.
  assert.equal(calls(), 3);
  assert.equal(collectCalls(), 3);
  // The bound is wall-clock (a deadline), not a sum of nominal intervals:
  // the final sleep is capped to the REMAINING budget (20_000 - 15_000 =
  // 5_000), not the full 7_500 nominal interval -- PR #2023 review (Codex
  // P2). Without this cap the loop would run 500ms past its documented
  // 20s bound on this exact input.
  assert.deepEqual(sleptMs(), [7_500, 7_500, 5_000]);
  assert.equal(now(), 20_000);
});

test('unchanged pending-review watches skip rich collection until the last in-budget recheck', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  let watches = 0;
  deps.watchPendingReview = (_argv, previous) => {
    watches += 1;
    return { kind: 'unchanged', fingerprint: previous ?? 'baseline' };
  };
  const { sleep, now } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.deepEqual(verdict?.reasons, [
    'copilot has not reviewed this pull request yet',
  ]);
  // Anchor, one unchanged tick, the terminal tick, and a re-anchor after
  // that still-pending recheck. Only the initial verdict and the terminal
  // recheck collect. The watch never sets ready.
  assert.equal(watches, 4);
  assert.equal(collectCalls(), 2);
});

test('a changed pending-review watch collects one fresh verdict and can become ready only from that collection', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] }), baseInputs({ reviews: [copilotReview()] })],
    baseOptions(),
  );
  let watches = 0;
  deps.watchPendingReview = () => {
    watches += 1;
    return watches === 1
      ? { kind: 'unchanged', fingerprint: 'baseline' }
      : { kind: 'changed', fingerprint: 'review-arrived' };
  };
  const { sleep, now } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 60_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 0);
  assert.equal(verdict?.ready, true);
  assert.equal(watches, 2);
  assert.equal(collectCalls(), 2);
});

test('unknown pending-review watch evidence collects again and stays not ready', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  deps.watchPendingReview = (_argv, previous) => {
    if (previous === null) {
      return { kind: 'unchanged', fingerprint: 'baseline' };
    }
    return { kind: 'unknown', fingerprint: null };
  };
  const { sleep, now } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.equal(collectCalls(), 3);
});

test('a baseline watch newer than the verdict does not skip later collection', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const { sleep, now, sleptMs } = fakeClock();
  deps.watchPendingReview = () => ({
    kind: 'unchanged',
    fingerprint: 'with-review',
    reviews: [
      {
        user: { login: 'copilot-pull-request-reviewer[bot]' },
        state: 'COMMENTED',
        commit_id: 'abc',
        submitted_at: '2026-09-28T00:00:00Z',
        body: 'arrived during the gap',
      },
    ],
  });
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  // Each anchor sees a review the verdict missed, collects once more,
  // then stops. The 20s budget still sleeps 7.5s, 7.5s, and the
  // remaining 5s instead of tight-looping on that disagreement.
  assert.equal(collectCalls(), 6);
  assert.deepEqual(sleptMs(), [7_500, 7_500, 5_000]);
});

test('a changed watch does not become the baseline when the fresh verdict missed it', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const extra = {
    user: { login: 'copilot-pull-request-reviewer[bot]' },
    state: 'COMMENTED',
    commit_id: 'abc',
    submitted_at: '2026-09-28T00:00:00Z',
    body: 'landed after the verdict',
  };
  const { sleep, now, sleptMs } = fakeClock();
  let watches = 0;
  deps.watchPendingReview = (_argv, previous) => {
    watches += 1;
    if (watches === 1) {
      return { kind: 'unchanged', fingerprint: 'empty', reviews: [] };
    }
    const fingerprint = 'new-review';
    return {
      kind:
        previous === null || previous === fingerprint ? 'unchanged' : 'changed',
      fingerprint,
      reviews: [extra],
    };
  };
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 40_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  // Adopting the changed watch as the baseline would skip the middle
  // ticks. Each disagreement collects once more, then waits out the
  // same 7.5s cadence (five full intervals plus the remaining 2.5s).
  assert.equal(collectCalls(), 11);
  assert.deepEqual(sleptMs(), [7_500, 7_500, 7_500, 7_500, 7_500, 2_500]);
});

test('a GraphQL verdict and a REST watch with the same review still skip', () => {
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({
        reviews: [
          {
            id: 'PRR_1',
            author: { login: 'coderabbitai[bot]' },
            submittedAt: '2026-09-28T00:00:00Z',
            commitId: 'ABC',
            body: 'note',
          },
        ],
      }),
    ],
    baseOptions(),
  );
  let watches = 0;
  deps.watchPendingReview = (_argv, previous) => {
    watches += 1;
    return {
      kind: 'unchanged',
      fingerprint: previous ?? 'matched',
      reviews: [
        {
          id: 99,
          user: { login: 'coderabbitai[bot]' },
          state: 'COMMENTED',
          commit_id: 'abc',
          submitted_at: '2026-09-28T00:00:00.000Z',
          body: 'note',
        },
      ],
    };
  };
  const { sleep, now } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.equal(watches, 4);
  assert.equal(collectCalls(), 2);
});

test('a GraphQL app login and a REST [bot] login for the same review still skip', () => {
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({
        reviews: [
          {
            id: 'PRR_1',
            author: { login: 'coderabbitai' },
            submittedAt: '2026-09-28T00:00:00Z',
            commitId: 'ABC',
            body: 'note',
          },
        ],
      }),
    ],
    baseOptions(),
  );
  let watches = 0;
  deps.watchPendingReview = (_argv, previous) => {
    watches += 1;
    return {
      kind: 'unchanged',
      fingerprint: previous ?? 'matched',
      reviews: [
        {
          id: 99,
          user: { login: 'coderabbitai[bot]' },
          state: 'COMMENTED',
          commit_id: 'abc',
          submitted_at: '2026-09-28T00:00:00.000Z',
          body: 'note',
        },
      ],
    };
  };
  const { sleep, now } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.equal(watches, 4);
  assert.equal(collectCalls(), 2);
});

test('a watch fingerprint for a different HEAD is not an unchanged baseline', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const { sleep, now, sleptMs } = fakeClock();
  let watches = 0;
  deps.watchPendingReview = () => {
    watches += 1;
    return {
      kind: 'unchanged',
      fingerprint: JSON.stringify({ headSha: OTHER_SHA, reviews: [] }),
      reviews: [],
    };
  };
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.equal(collectCalls(), 6);
  assert.equal(watches, 6);
  assert.deepEqual(sleptMs(), [7_500, 7_500, 5_000]);
});

test('a review the opening anchor already sees is collected before the first sleep', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] }), baseInputs({ reviews: [copilotReview()] })],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  deps.watchPendingReview = () => ({
    kind: 'unchanged',
    fingerprint: 'arrived',
    reviews: [
      {
        user: { login: 'copilot-pull-request-reviewer[bot]' },
        state: 'COMMENTED',
        commit_id: HEAD,
        submitted_at: '2026-09-28T00:00:00Z',
        body: 'landed',
      },
    ],
  });
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 5_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 0);
  assert.equal(verdict?.ready, true);
  assert.equal(collectCalls(), 2);
  assert.equal(calls(), 0);
});

test('a collection that finishes after the deadline does not start another watch', () => {
  let collects = 0;
  let watches = 0;
  const clock = fakeClock();
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      collects += 1;
      if (collects >= 2) clock.sleep(20_000);
      return {
        inputs: baseInputs({ reviews: [] }),
        options: baseOptions(),
      };
    },
    watchPendingReview: () => {
      watches += 1;
      if (watches === 1) {
        return { kind: 'unchanged', fingerprint: 'baseline', reviews: [] };
      }
      return { kind: 'changed', fingerprint: 'moved', reviews: [] };
    },
  };
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    {
      maxWaitMs: 20_000,
      pollIntervalMs: 7_500,
      sleep: clock.sleep,
      now: clock.now,
    },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.equal(collects, 2);
  assert.equal(watches, 2);
});

test('a pending-review watch that exhausts the deadline does not start a full collection', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const { sleep, now } = fakeClock();
  let watches = 0;
  deps.watchPendingReview = () => {
    watches += 1;
    if (watches === 1) {
      return { kind: 'unchanged', fingerprint: 'baseline', reviews: [] };
    }
    sleep(20_000);
    return {
      kind: 'changed',
      fingerprint: 'late-review',
      reviews: [
        {
          user: { login: 'copilot-pull-request-reviewer[bot]' },
          submitted_at: '2026-09-28T00:00:00Z',
          commit_id: 'abc',
          body: 'late',
        },
      ],
    };
  };
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.equal(watches, 2);
  assert.equal(collectCalls(), 1);
});

test('pending-review fingerprint changes on HEAD movement, a new review, and a body edit', () => {
  const base = pendingReviewFingerprint({
    headSha: 'abc',
    reviews: [
      {
        id: 7,
        user: { login: 'copilot-pull-request-reviewer[bot]' },
        state: 'COMMENTED',
        commit_id: 'abc',
        submitted_at: '2026-09-28T00:00:00Z',
        body: 'original',
      },
    ],
  });
  assert.equal(classifyPendingReviewWatch(base, base), 'unchanged');
  assert.equal(classifyPendingReviewWatch(null, base), 'unchanged');
  assert.equal(classifyPendingReviewWatch(base, null), 'unknown');
  assert.equal(
    classifyPendingReviewWatch(
      base,
      pendingReviewFingerprint({
        headSha: 'def',
        reviews: [
          {
            id: 7,
            user: { login: 'copilot-pull-request-reviewer[bot]' },
            state: 'COMMENTED',
            commit_id: 'abc',
            submitted_at: '2026-09-28T00:00:00Z',
            body: 'original',
          },
        ],
      }),
    ),
    'changed',
  );
  assert.equal(
    classifyPendingReviewWatch(
      base,
      pendingReviewFingerprint({
        headSha: 'abc',
        reviews: [
          {
            id: 8,
            user: { login: 'copilot-pull-request-reviewer[bot]' },
            state: 'COMMENTED',
            commit_id: 'abc',
            submitted_at: '2026-09-28T00:05:00Z',
            body: 'original',
          },
        ],
      }),
    ),
    'changed',
  );
  assert.equal(
    classifyPendingReviewWatch(
      base,
      pendingReviewFingerprint({
        headSha: 'abc',
        reviews: [
          {
            id: 7,
            user: { login: 'copilot-pull-request-reviewer[bot]' },
            state: 'COMMENTED',
            commit_id: 'abc',
            submitted_at: '2026-09-28T00:00:00Z',
            body: 'edited finding',
          },
        ],
      }),
    ),
    'changed',
  );
});

// kurone-kito/idd-skill#3591 AC 3: the pending-review watch only reads the PR
// HEAD and its review list, so each same-HEAD activity class below is
// invisible to it -- the stub keeps reporting `unchanged`. Every fixture pairs
// a still-pending initial verdict with a terminal recheck whose full evidence
// differs by exactly that one class, and asserts the returned verdict is the
// terminal collection's, never the cached initial one. The stub stands in for
// the real watch's blindness to these classes: it proves the poll wiring and
// the verdict logic, while the default watch's own HEAD/review contract is
// covered by the gh-stubbed tests below and the exact skip timing by the
// 'unchanged pending-review watches skip rich collection' test above.
interface BlindWatchStep {
  inputs: AdvisoryConvergenceInputs;
  options: AdvisoryConvergenceOptions;
}

function runPollWithBlindWatch(steps: BlindWatchStep[]) {
  let index = 0;
  let collects = 0;
  let watches = 0;
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      collects += 1;
      const step = steps[Math.min(index, steps.length - 1)];
      if (index < steps.length - 1) index += 1;
      return step;
    },
    watchPendingReview: (_argv, previous) => {
      watches += 1;
      return { kind: 'unchanged', fingerprint: previous ?? 'baseline' };
    },
  };
  const { sleep, now } = fakeClock();
  const result = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  return { ...result, collects, watches };
}

function blindWatchThread(
  id: string,
  {
    isResolved = false,
    replyEditedAt,
  }: {
    isResolved?: boolean;
    replyEditedAt?: string | null;
  } = {},
) {
  const replies =
    replyEditedAt === undefined
      ? []
      : [
          {
            author: { login: TRUSTED },
            body: '**Rejected** — not applicable to this change.',
            createdAt: RECENT,
            updatedAt: RECENT,
            lastEditedAt: replyEditedAt,
          },
        ];
  return {
    id,
    isResolved,
    comments: {
      nodes: [
        {
          author: { login: COPILOT_LOGIN },
          body: 'nit: consider extracting this into a helper',
          createdAt: OLD,
          updatedAt: OLD,
        },
        ...replies,
      ],
    },
  };
}

const BLIND_WATCH_CASES: {
  label: string;
  initial: BlindWatchStep;
  terminal: BlindWatchStep;
  check: (verdict: AdvisoryConvergenceVerdict) => void;
}[] = [
  {
    label: 'a same-HEAD comment edited in place',
    initial: {
      inputs: baseInputs({
        threads: [blindWatchThread('PRT_EDIT', { replyEditedAt: null })],
      }),
      options: baseOptions(),
    },
    terminal: {
      inputs: baseInputs({
        threads: [blindWatchThread('PRT_EDIT', { replyEditedAt: RECENT })],
      }),
      options: baseOptions(),
    },
    check: (verdict) => {
      assert.deepEqual(verdict.threads.blockingIds, ['PRT_EDIT']);
    },
  },
  {
    label: 'a late finding thread on the same HEAD',
    initial: { inputs: baseInputs(), options: baseOptions() },
    terminal: {
      inputs: baseInputs({ threads: [blindWatchThread('PRT_LATE')] }),
      options: baseOptions(),
    },
    check: (verdict) => {
      assert.deepEqual(verdict.threads.blockingIds, ['PRT_LATE']);
    },
  },
  {
    label: 'a resolved thread that was reopened',
    initial: {
      inputs: baseInputs({
        threads: [blindWatchThread('PRT_REOPEN', { isResolved: true })],
      }),
      options: baseOptions(),
    },
    terminal: {
      inputs: baseInputs({
        threads: [blindWatchThread('PRT_REOPEN', { isResolved: false })],
      }),
      options: baseOptions(),
    },
    check: (verdict) => {
      assert.deepEqual(verdict.threads.blockingIds, ['PRT_REOPEN']);
    },
  },
  {
    label: 'a changed check-suite observation that moves the deadline clock',
    initial: { inputs: baseInputs(), options: baseOptions() },
    terminal: {
      inputs: baseInputs(),
      options: baseOptions({ headObservedAt: OLD }),
    },
    check: (verdict) => {
      assert.equal(verdict.deadline.passed, true);
    },
  },
  {
    label: 'a changed trust configuration',
    initial: {
      inputs: baseInputs({
        threads: [blindWatchThread('PRT_TRUST', { replyEditedAt: null })],
      }),
      options: baseOptions(),
    },
    terminal: {
      inputs: baseInputs({
        threads: [blindWatchThread('PRT_TRUST', { replyEditedAt: null })],
      }),
      options: baseOptions({ trustedMarkerLogins: [] }),
    },
    check: (verdict) => {
      assert.deepEqual(verdict.threads.blockingIds, ['PRT_TRUST']);
    },
  },
];

for (const { label, initial, terminal, check } of BLIND_WATCH_CASES) {
  test(`#3591 AC 3: ${label} is observed by the terminal full collection while the watch stays unchanged`, () => {
    const { verdict, exitCode, collects, watches } = runPollWithBlindWatch([
      initial,
      terminal,
    ]);
    // The initial verdict is still-pending only, so the poll starts; the
    // terminal recheck is the second (and last) full collection.
    assert.equal(collects, 2);
    assert.ok(watches >= 2);
    assert.ok(verdict);
    assertValidVerdict(verdict);
    assert.equal(verdict.ready, false);
    assert.equal(exitCode, 1);
    check(verdict);
  });
}

// Reads the scenario the fake `gh` should serve from a file the test rewrites
// between watch calls, so one installed stub can answer successive reads
// differently. The stub answers only the calls the default watch makes (the
// one combined `repo view --json owner,name` resolution, `gh pr view` for the
// HEAD, and the paginated REST review list) and fails any other call loudly,
// including an owner-only or name-only `repo view`.
const DEFAULT_WATCH_GH_STUB = `
const fs = require('node:fs');
const scenario = JSON.parse(fs.readFileSync(process.env.IDD_WATCH_STUB_SCENARIO, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.IDD_WATCH_STUB_CALLS, args.join(' ') + '\\n');
const after = (flag) => args[args.indexOf(flag) + 1];
const expectedRepo = scenario.expectedRepo || 'example-owner/example-repo';
if (args[0] === 'repo' && args[1] === 'view') {
  const resolution = scenario.repoResolution;
  if (!resolution || args.join(' ') !== 'repo view --json owner,name') {
    process.stderr.write('unexpected repo view argv: ' + args.join(' ') + '\\n');
    process.exit(1);
  }
  if (resolution.fails) {
    process.stderr.write('gh: repo view failed\\n');
    process.exit(1);
  }
  if (resolution.body !== undefined) {
    process.stdout.write(resolution.body + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ owner: { login: resolution.owner }, name: resolution.name }) + '\\n');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const fields = String(after('--json')).split(',');
  if (args[2] !== '1234' || after('-R') !== expectedRepo || !fields.includes('headRefOid')) {
    process.stderr.write('unexpected pr view argv: ' + args.join(' ') + '\\n');
    process.exit(1);
  }
  if (scenario.headFails) {
    process.stderr.write('gh: pr view failed\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ headRefOid: scenario.head, author: { login: 'someone' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/' + expectedRepo + '/pulls/1234/reviews') {
  if (!args.includes('--paginate')) {
    process.stderr.write('unexpected reviews argv: ' + args.join(' ') + '\\n');
    process.exit(1);
  }
  if (scenario.reviewsFail) {
    process.stderr.write('gh: reviews failed\\n');
    process.exit(1);
  }
  process.stdout.write(scenario.reviews.map((row) => JSON.stringify(row)).join('\\n') + '\\n');
  process.exit(0);
}
process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n');
process.exit(1);
`;

function withDefaultWatchGhStub(
  run: (
    setScenario: (scenario: Record<string, unknown>) => void,
    ghCalls: () => string[],
  ) => void,
): void {
  const restoreGh = stubExecutable('gh', DEFAULT_WATCH_GH_STUB);
  const previousScenario = process.env.IDD_WATCH_STUB_SCENARIO;
  const previousCalls = process.env.IDD_WATCH_STUB_CALLS;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'idd-default-watch-'));
    const scenarioPath = join(dir, 'scenario.json');
    const callsPath = join(dir, 'calls.log');
    writeFileSync(callsPath, '');
    process.env.IDD_WATCH_STUB_SCENARIO = scenarioPath;
    process.env.IDD_WATCH_STUB_CALLS = callsPath;
    run(
      (scenario) => {
        writeFileSync(scenarioPath, JSON.stringify(scenario));
      },
      () => readFileSync(callsPath, 'utf8').split('\n').filter(Boolean),
    );
  } finally {
    restoreGh();
    for (const [name, value] of [
      ['IDD_WATCH_STUB_SCENARIO', previousScenario],
      ['IDD_WATCH_STUB_CALLS', previousCalls],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

const DEFAULT_WATCH_ARGV = [
  '--pr',
  '1234',
  '--owner',
  'example-owner',
  '--repo',
  'example-repo',
];

function defaultWatchReview(id: number, body = 'looks fine') {
  return {
    id,
    user: { login: 'copilot-pull-request-reviewer[bot]' },
    state: 'COMMENTED',
    commit_id: HEAD,
    submitted_at: '2026-09-28T00:00:00Z',
    body,
  };
}

test('the default pending-review watch reports unchanged for the same HEAD and reviews, then changed once a review or HEAD moves', () => {
  withDefaultWatchGhStub((setScenario) => {
    setScenario({ head: HEAD, reviews: [defaultWatchReview(7)] });
    const first = watchPendingReviewFromGitHub(DEFAULT_WATCH_ARGV, null);
    assert.equal(first.kind, 'unchanged');
    assert.equal(first.reviews?.length, 1);
    assert.equal(
      (JSON.parse(first.fingerprint ?? 'null') as { headSha: string }).headSha,
      HEAD,
    );

    const again = watchPendingReviewFromGitHub(
      DEFAULT_WATCH_ARGV,
      first.fingerprint,
    );
    assert.equal(again.kind, 'unchanged');

    setScenario({
      head: HEAD,
      reviews: [defaultWatchReview(7), defaultWatchReview(8, 'a new review')],
    });
    const arrived = watchPendingReviewFromGitHub(
      DEFAULT_WATCH_ARGV,
      first.fingerprint,
    );
    assert.equal(arrived.kind, 'changed');
    assert.equal(arrived.reviews?.length, 2);

    setScenario({ head: OTHER_SHA, reviews: [defaultWatchReview(7)] });
    const moved = watchPendingReviewFromGitHub(
      DEFAULT_WATCH_ARGV,
      first.fingerprint,
    );
    assert.equal(moved.kind, 'changed');

    setScenario({ head: HEAD, reviews: [defaultWatchReview(7, 'edited')] });
    const edited = watchPendingReviewFromGitHub(
      DEFAULT_WATCH_ARGV,
      first.fingerprint,
    );
    assert.equal(edited.kind, 'changed');
  });
});

test('the default pending-review watch reports unknown, never an empty success, for a failing HEAD read, a blank HEAD, a failing review list, or a missing --pr', () => {
  withDefaultWatchGhStub((setScenario, ghCalls) => {
    const unknownWatch = { kind: 'unknown', fingerprint: null };

    setScenario({ head: HEAD, reviews: [], headFails: true });
    assert.deepEqual(
      watchPendingReviewFromGitHub(DEFAULT_WATCH_ARGV, 'previous'),
      unknownWatch,
    );

    setScenario({ head: '   ', reviews: [defaultWatchReview(7)] });
    assert.deepEqual(
      watchPendingReviewFromGitHub(DEFAULT_WATCH_ARGV, 'previous'),
      unknownWatch,
    );

    setScenario({ head: HEAD, reviews: [], reviewsFail: true });
    assert.deepEqual(
      watchPendingReviewFromGitHub(DEFAULT_WATCH_ARGV, 'previous'),
      unknownWatch,
    );

    // A missing --pr must short-circuit before any gh call; a stub that
    // rejects the resulting malformed argv would otherwise mask a removed
    // guard behind the generic failure path.
    setScenario({ head: HEAD, reviews: [defaultWatchReview(7)] });
    const callsBefore = ghCalls().length;
    assert.deepEqual(
      watchPendingReviewFromGitHub(['--owner', 'o', '--repo', 'r'], 'previous'),
      unknownWatch,
    );
    assert.equal(ghCalls().length, callsBefore);
  });
});

// kurone-kito/idd-skill#3617: the shipped workflow runs the helper without
// --owner or --repo, so the watch must resolve the repository from the
// checkout (one `gh repo view` read) once per poll, not on every tick.
const NO_REPO_ARGV = ['--pr', '1234'];

const REPO_RESOLUTION = { owner: 'example-owner', name: 'example-repo' };

function countGhCalls(ghCalls: () => string[], prefix: string): number {
  return ghCalls().filter((call) => call.startsWith(prefix)).length;
}

test('the pending-review watch resolves the repository once across ticks when argv has no --owner or --repo', () => {
  withDefaultWatchGhStub((setScenario, ghCalls) => {
    setScenario({
      head: HEAD,
      reviews: [defaultWatchReview(7)],
      repoResolution: REPO_RESOLUTION,
    });
    const watch = createPendingReviewWatch();
    let previous: string | null = null;
    for (let tick = 0; tick < 3; tick += 1) {
      const result = watch(NO_REPO_ARGV, previous);
      assert.equal(result.kind, 'unchanged');
      previous = result.fingerprint;
    }
    // One resolution is exactly one read (owner and name together); every
    // tick still reads the HEAD and the review list once each.
    assert.equal(countGhCalls(ghCalls, 'repo view'), 1);
    assert.equal(countGhCalls(ghCalls, 'pr view'), 3);
    assert.equal(countGhCalls(ghCalls, 'api '), 3);
  });
});

// The only test that drives the exported singleton without --owner and
// --repo: its cache lives for the whole test process, so any other case that
// needs a resolution builds its own instance with createPendingReviewWatch().
test('the exported default pending-review watch shares one cached repository resolution across ticks', () => {
  withDefaultWatchGhStub((setScenario, ghCalls) => {
    setScenario({
      head: HEAD,
      reviews: [defaultWatchReview(7)],
      repoResolution: REPO_RESOLUTION,
    });
    let previous: string | null = null;
    for (let tick = 0; tick < 3; tick += 1) {
      const result = watchPendingReviewFromGitHub(NO_REPO_ARGV, previous);
      assert.equal(result.kind, 'unchanged');
      previous = result.fingerprint;
    }
    assert.equal(countGhCalls(ghCalls, 'repo view'), 1);
  });
});

test('the pending-review watch never resolves the repository when --owner and --repo are given', () => {
  withDefaultWatchGhStub((setScenario, ghCalls) => {
    // No repoResolution in the scenario: the stub fails any `repo view`.
    setScenario({ head: HEAD, reviews: [defaultWatchReview(7)] });
    const watch = createPendingReviewWatch();
    assert.equal(watch(DEFAULT_WATCH_ARGV, null).kind, 'unchanged');
    assert.equal(watch(DEFAULT_WATCH_ARGV, 'previous').kind, 'changed');
    assert.equal(countGhCalls(ghCalls, 'repo view'), 0);
  });
});

test('the pending-review watch keeps a given --owner or --repo and fills only the missing half from one cached resolution', () => {
  // Each resolved half differs from its flag, so a watch that preferred the
  // resolved value over the flag would ask for the wrong repository and fail.
  const cases = [
    {
      flag: ['--owner', 'flag-owner'],
      resolution: { owner: 'resolved-owner', name: 'example-repo' },
      expectedRepo: 'flag-owner/example-repo',
    },
    {
      flag: ['--repo', 'flag-repo'],
      resolution: { owner: 'example-owner', name: 'resolved-repo' },
      expectedRepo: 'example-owner/flag-repo',
    },
  ];
  for (const { flag, resolution, expectedRepo } of cases) {
    withDefaultWatchGhStub((setScenario, ghCalls) => {
      setScenario({
        head: HEAD,
        reviews: [defaultWatchReview(7)],
        repoResolution: resolution,
        expectedRepo,
      });
      const watch = createPendingReviewWatch();
      const argv = ['--pr', '1234', ...flag];
      const first = watch(argv, null);
      assert.equal(first.kind, 'unchanged', expectedRepo);
      assert.equal(watch(argv, first.fingerprint).kind, 'unchanged');
      assert.equal(countGhCalls(ghCalls, 'repo view'), 1, expectedRepo);
    });
  }
});

test('a failing repository resolution is unknown, is not cached, and the next tick retries and then caches', () => {
  withDefaultWatchGhStub((setScenario, ghCalls) => {
    const unknownWatch = { kind: 'unknown', fingerprint: null };
    const watch = createPendingReviewWatch();
    const base = { head: HEAD, reviews: [defaultWatchReview(7)] };

    // The read exits non-zero, so nothing else is read.
    setScenario({
      ...base,
      repoResolution: { ...REPO_RESOLUTION, fails: true },
    });
    assert.deepEqual(watch(NO_REPO_ARGV, 'previous'), unknownWatch);
    assert.equal(countGhCalls(ghCalls, 'repo view'), 1);
    assert.equal(countGhCalls(ghCalls, 'pr view'), 0);

    // The read exits 0 with a body that is not a JSON object: still unknown,
    // and nothing is kept.
    setScenario({
      ...base,
      repoResolution: { ...REPO_RESOLUTION, body: 'not a json object' },
    });
    assert.deepEqual(watch(NO_REPO_ARGV, 'previous'), unknownWatch);
    assert.equal(countGhCalls(ghCalls, 'repo view'), 2);
    assert.equal(countGhCalls(ghCalls, 'pr view'), 0);

    // The next tick retries and resolves, then later ticks reuse the result.
    setScenario({ ...base, repoResolution: REPO_RESOLUTION });
    const recovered = watch(NO_REPO_ARGV, null);
    assert.equal(recovered.kind, 'unchanged');
    assert.equal(countGhCalls(ghCalls, 'repo view'), 3);
    assert.equal(watch(NO_REPO_ARGV, recovered.fingerprint).kind, 'unchanged');
    assert.equal(countGhCalls(ghCalls, 'repo view'), 3);
  });
});

test('a blank repository resolution is unknown, reads nothing else, and is not cached', () => {
  withDefaultWatchGhStub((setScenario, ghCalls) => {
    const watch = createPendingReviewWatch();
    const base = { head: HEAD, reviews: [defaultWatchReview(7)] };

    for (const blank of [
      { ...REPO_RESOLUTION, owner: '' },
      { ...REPO_RESOLUTION, name: '' },
    ]) {
      setScenario({ ...base, repoResolution: blank });
      assert.deepEqual(watch(NO_REPO_ARGV, 'previous'), {
        kind: 'unknown',
        fingerprint: null,
      });
    }
    assert.equal(countGhCalls(ghCalls, 'pr view'), 0);
    assert.equal(countGhCalls(ghCalls, 'api '), 0);
    assert.equal(countGhCalls(ghCalls, 'repo view'), 2);

    setScenario({ ...base, repoResolution: REPO_RESOLUTION });
    assert.equal(watch(NO_REPO_ARGV, null).kind, 'unchanged');
    assert.equal(countGhCalls(ghCalls, 'repo view'), 3);
  });
});

function runPollWithThrowingWatch(throwsFrom: number) {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  let watches = 0;
  const previousFingerprints: (string | null)[] = [];
  deps.watchPendingReview = (_argv, previous) => {
    watches += 1;
    previousFingerprints.push(previous);
    if (watches < throwsFrom) {
      return { kind: 'unchanged', fingerprint: 'baseline' };
    }
    throw new Error('watch transport failure');
  };
  const { sleep, now } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 7_500, sleep, now },
  );
  return {
    verdict,
    exitCode,
    collects: collectCalls(),
    watches,
    previousFingerprints,
  };
}

test('a pending-review watch that throws on the opening anchor is unknown, so every in-budget tick collects and none becomes ready', () => {
  const { verdict, exitCode, collects, watches, previousFingerprints } =
    runPollWithThrowingWatch(1);
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.deepEqual(verdict?.reasons, [
    'copilot has not reviewed this pull request yet',
  ]);
  // With no baseline the loop never skips a collection: the initial verdict
  // plus two in-budget rechecks, exactly as when no watch is injected.
  assert.ok(watches >= 1);
  // No anchor was ever taken, so no call is handed a baseline fingerprint.
  assert.ok(previousFingerprints.every((previous) => previous === null));
  assert.equal(collects, 3);
});

test('a pending-review watch that anchors and then throws on a later tick is unknown, so that tick collects instead of skipping', () => {
  const { verdict, exitCode, collects, watches, previousFingerprints } =
    runPollWithThrowingWatch(2);
  assert.equal(exitCode, 1);
  assert.equal(verdict?.ready, false);
  assert.deepEqual(verdict?.reasons, [
    'copilot has not reviewed this pull request yet',
  ]);
  // Anchor (unchanged), then the first tick's watch throws. Were the throw
  // treated as unchanged, that tick would skip and only the terminal recheck
  // would collect (2 collections); unknown evidence collects at once and
  // drops the baseline, so the last in-budget tick collects too (3).
  assert.ok(watches >= 2);
  // The opening anchor was adopted as the baseline: the first tick's watch
  // is handed it, which a rejected anchor would not do.
  assert.equal(previousFingerprints[0], null);
  assert.equal(previousFingerprints[1], 'baseline');
  assert.equal(collects, 3);
});

test('runAdvisoryConvergenceWithPoll: pollIntervalMs >= maxWaitMs yields zero re-checks, not an over-budget one', () => {
  // Edge case flagged during #2023 review round 2's guard fix: a caller
  // (never production, which always uses the < defaults below) configuring
  // an interval at least as large as the whole budget means the first sleep
  // alone exhausts it, so the guard must skip the re-check entirely rather
  // than launch one over an already-consumed budget.
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const { sleep, now, calls, sleptMs } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 10_000, pollIntervalMs: 30_000, sleep, now },
  );
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 1);
  assert.equal(calls(), 1);
  assert.deepEqual(sleptMs(), [10_000]);
  // Only the initial (pre-loop) collect() call -- zero in-loop re-checks.
  assert.equal(collectCalls(), 1);
});

test('runAdvisoryConvergenceWithPoll: slow collection time counts against the wall-clock budget, not just sleep time', () => {
  // Simulate a slow `gh` collection pass (production `collectFromGitHub`
  // performs several real, potentially paginated API calls per re-check)
  // by having `collect()` itself advance the shared fake clock by 6s --
  // exactly the scenario Codex's P2 finding warned a sleep-only budget
  // would miss. With a 1s nominal poll interval and a 20s bound, a
  // sleep-only-counting implementation (the pre-fix behavior, which summed
  // only the nominal interval per iteration) would run roughly 20
  // iterations before noticing the budget was exhausted. The wall-clock
  // deadline fix must notice the extra 6s consumed by each collect() call
  // too, and stop far sooner.
  const { sleep, now } = fakeClock();
  let collectCalls = 0;
  const collectStartTimes: number[] = [];
  const collectEndTimes: number[] = [];
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      collectCalls += 1;
      collectStartTimes.push(now());
      sleep(6_000);
      collectEndTimes.push(now());
      return { inputs: baseInputs({ reviews: [] }), options: baseOptions() };
    },
  };
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 20_000, pollIntervalMs: 1_000, sleep, now },
  );
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 1);
  // A sleep-only-counting loop would need ~20 poll iterations (21 total
  // collect() calls) before its naive waitedMs sum reached 20_000. The
  // wall-clock deadline fix stops in single digits once real elapsed time
  // (sleep + collection) crosses the bound.
  assert.ok(
    collectCalls < 10,
    `expected far fewer than 10 collect() calls under the wall-clock fix, got ${collectCalls}`,
  );
  // #2023 review round 2 (Codex/Copilot, on this exact test): asserting
  // only the call count missed that the LAST re-check could still start at
  // or after the deadline and run long uncounted. Assert elapsed virtual
  // time directly: `runAdvisoryConvergenceWithPoll` reads `now()` for its
  // deadline right after the initial (pre-loop) collect() call returns, so
  // the deadline is `collectEndTimes[0] + maxWaitMs`; no IN-LOOP re-check
  // (every collectStartTimes entry after the first) may start at or after
  // it -- that is exactly the guard this fix adds.
  const deadline = collectEndTimes[0] + 20_000;
  for (const startedAt of collectStartTimes.slice(1)) {
    assert.ok(
      startedAt < deadline,
      `expected re-check start ${startedAt} to be before deadline ${deadline}`,
    );
  }
});

test('runAdvisoryConvergenceWithPoll: does not poll for any other not-ready reason', () => {
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({
        reviews: [copilotReview({ commitId: OTHER_SHA })],
      }),
    ],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { sleep, now },
  );
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 1);
  assert.equal(collectCalls(), 1);
  assert.equal(calls(), 0);
});

test('runAdvisoryConvergenceWithPoll: without --assert never polls regardless of verdict', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [] })],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234'],
    deps,
    { sleep, now },
  );
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 0);
  assert.equal(collectCalls(), 1);
  assert.equal(calls(), 0);
});

test('runAdvisoryConvergenceWithPoll: --help short-circuits before collecting or sleeping', () => {
  let called = false;
  const deps: AdvisoryConvergenceDeps = {
    collect: () => {
      called = true;
      return { inputs: baseInputs(), options: baseOptions() };
    },
  };
  const { sleep, now, calls } = fakeClock();
  const { help, exitCode } = runAdvisoryConvergenceWithPoll(['--help'], deps, {
    sleep,
    now,
  });
  assert.equal(help, true);
  assert.equal(exitCode, 0);
  assert.equal(called, false);
  assert.equal(calls(), 0);
});

test('runAdvisoryConvergenceWithPoll: a reason change mid-poll stops the loop immediately instead of exhausting the window', () => {
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({ reviews: [] }),
      baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
    ],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 60_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(verdict?.ready, false);
  assert.equal(verdict?.review.found, true);
  assert.equal(exitCode, 1);
  // Stops after the single re-check that reveals the new (off-HEAD) review
  // -- must not keep polling out the rest of the 60s window once the
  // blocking reason is no longer the sole "not reviewed yet" case.
  assert.equal(calls(), 1);
  assert.equal(collectCalls(), 2);
});

test('runAdvisoryConvergenceWithPoll: review lands on HEAD mid-poll with outstanding items still fails (no weakening)', () => {
  // The issue's own acceptance criterion: "lands with outstanding items"
  // must still fail exactly as today -- landing on HEAD is not itself
  // enough to pass if the review carries actionable items.
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({ reviews: [] }),
      baseInputs({ reviews: [copilotReview({ itemCount: 1 })] }),
    ],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    { maxWaitMs: 60_000, pollIntervalMs: 7_500, sleep, now },
  );
  assert.equal(verdict?.review.found, true);
  assert.equal(verdict?.review.matchesHead, true);
  assert.equal(verdict?.review.satisfied, false);
  assert.equal(verdict?.converged, false);
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 1);
  assert.ok(
    verdict?.reasons.some((reason) => reason.includes('actionable item')),
  );
  // Stops after the single re-check that reveals the on-HEAD review with
  // outstanding items -- not the sole "not reviewed yet" case anymore, so
  // it must not keep polling out the rest of the window.
  assert.equal(calls(), 1);
  assert.equal(collectCalls(), 2);
});

function baseValidConfig(overrides: Record<string, unknown> = {}) {
  return {
    iddVersion: '0.1.0',
    markerPrefix: 'idd-skill',
    mergePolicy: 'fully_autonomous_merge',
    reviewPolicy: 'copilot-advisory',
    threadResolutionPolicy: 'fast-agent-resolve',
    claimTiming: { staleAge: 'PT24H', heartbeatInterval: 'PT12H' },
    trustedMarkerActors: ['kurone-kito'],
    commands: {
      'install-deps': 'true',
      'fix-validate': 'true',
      'pre-push-validate': 'true',
      'post-fix-validate': 'true',
    },
    ...overrides,
  };
}

function writeConfigFixture(
  sandbox: string,
  config: Record<string, unknown>,
): string {
  const configPath = join(sandbox, '.github', 'idd', 'config.json');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return configPath;
}

test('readCopilotReviewPollPolicy: absent config path reproduces the hardcoded defaults exactly (#2333)', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'idd-advisory-convergence-poll-'));
  try {
    assert.deepEqual(
      readCopilotReviewPollPolicy(join(sandbox, 'does-not-exist.json')),
      {
        pollIntervalMs: DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS,
        maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
      },
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('readCopilotReviewPollPolicy: reads a configured advisoryConvergence section', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'idd-advisory-convergence-poll-'));
  try {
    const configPath = writeConfigFixture(
      sandbox,
      baseValidConfig({
        advisoryConvergence: {
          copilotReviewPollInterval: 'PT10S',
          copilotReviewPollMaxWait: 'PT2M',
        },
      }),
    );
    assert.deepEqual(readCopilotReviewPollPolicy(configPath), {
      pollIntervalMs: 10_000,
      maxWaitMs: 120_000,
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('readCopilotReviewPollPolicy: still honors advisoryConvergence when an unrelated top-level field is schema-invalid (#1359)', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'idd-advisory-convergence-poll-'));
  try {
    const configPath = writeConfigFixture(
      sandbox,
      baseValidConfig({
        advisoryConvergence: { copilotReviewPollInterval: 'PT10S' },
        unsupportedTopLevelKey: true,
      }),
    );
    assert.deepEqual(readCopilotReviewPollPolicy(configPath), {
      pollIntervalMs: 10_000,
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('readCopilotReviewPollPolicy: falls back to defaults when its own advisoryConvergence section is schema-invalid', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'idd-advisory-convergence-poll-'));
  try {
    const configPath = writeConfigFixture(
      sandbox,
      baseValidConfig({
        // Fractional seconds are not a valid whole-second duration.
        advisoryConvergence: { copilotReviewPollInterval: 'PT7.5S' },
      }),
    );
    assert.deepEqual(readCopilotReviewPollPolicy(configPath), {
      pollIntervalMs: DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS,
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('viewerProbeGhOptions captures gh stderr only under GitHub Actions', () => {
  // Under Actions: capture stderr (pipe) so the expected `gh api user` 403 does
  // not leak into the run log; stdout is still piped so viewerLogin is read.
  const ci = viewerProbeGhOptions({ GITHUB_ACTIONS: 'true' });
  assert.deepEqual(ci.stdio, ['ignore', 'pipe', 'pipe']);

  // Outside Actions: inherit stderr so a real local viewer-lookup failure
  // stays visible (the #1396 fail-noisy concern). Both are set explicitly.
  const local = ['ignore', 'pipe', 'inherit'];
  assert.deepEqual(viewerProbeGhOptions({}).stdio, local);
  assert.deepEqual(
    viewerProbeGhOptions({ GITHUB_ACTIONS: 'false' }).stdio,
    local,
  );
  // Only the literal string 'true' opts in (matches GitHub's own value).
  assert.deepEqual(viewerProbeGhOptions({ GITHUB_ACTIONS: '1' }).stdio, local);
});

test('formatAssertNextActions is empty when the verdict is ready (#2142)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          // #3258: a recognized shape -- an empty body is now fail-closed
          // (unrecognized), which this "verdict is ready" fixture must not
          // trigger.
          body: MINIMAL_V2_REVIEW_BODY,
        },
      ],
    }),
    baseOptions(),
  );
  assert.equal(verdict.ready, true);
  assert.equal(formatAssertNextActions(verdict), '');
});

test('formatAssertNextActions covers no-review and off-HEAD (#2142)', () => {
  const none = computeAdvisoryConvergenceVerdict(baseInputs(), baseOptions());
  const noneText = formatAssertNextActions(none);
  assert.match(noneText, /has not reviewed this PR/);
  assert.match(noneText, /registration evidence/);
  assert.match(
    noneText,
    /snapshot the matching review_requested event and request node before mutation/,
  );
  assert.match(noneText, /newer event/);
  assert.match(noneText, /review_requested/);
  // #2159: add-reviewer alone is not a complete request. #3500: the
  // executable next action must enter the guarded E14 procedure before any
  // mutation, rather than emitting a sequence whose initial mutations can
  // invalidate the procedure's before-snapshot.
  assert.match(noneText, /E14 REQUEST_NEEDED/);
  assert.match(noneText, /registration-proven-review-request/);
  assert.match(noneText, /account-typed fallback/);
  assert.match(noneText, /Do not run separate add-reviewer or REST commands/);
  assert.doesNotMatch(noneText, /gh pr edit \d+ --add-reviewer/);
  assert.match(noneText, /revalidate the claim and HEAD/);
  assert.doesNotMatch(noneText, /requested_reviewers -X POST/);
  assert.doesNotMatch(
    noneText,
    /<profile-selected-E14-guarded-registration-procedure>/,
  );
  assert.doesNotMatch(
    noneText,
    /copilot has not reviewed this pull request yet/,
  );

  const offHead = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: OTHER_SHA,
          itemCount: 0,
          body: '',
        },
      ],
    }),
    baseOptions(),
  );
  const offText = formatAssertNextActions(offHead);
  assert.match(offText, /not HEAD/);
  assert.match(offText, /advisory-wait-state\.mjs/);
});

test('formatAssertNextActions covers posted items, threads, and suppressed (#2142)', () => {
  const posted = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 2,
          body: '',
        },
      ],
    }),
    baseOptions(),
  );
  assert.match(formatAssertNextActions(posted), /2 posted item/);
  assert.match(formatAssertNextActions(posted), /resolve-review-thread/);

  const threads = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          body: '',
        },
      ],
      threads: [
        {
          id: 'thread-copilot-1',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'please extract this',
                createdAt: RECENT,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  const threadText = formatAssertNextActions(threads);
  assert.match(threadText, /thread-copilot-1/);
  assert.match(threadText, /resolve-review-thread/);

  const suppressed = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          body: '<details><summary>Suppressed comments (2)</summary></details>',
        },
      ],
    }),
    baseOptions(),
  );
  assert.match(formatAssertNextActions(suppressed), /suppressed comment/);
  assert.match(formatAssertNextActions(suppressed), /--type review-ack/);
});

test('formatAssertNextActions covers deadline, terminal, and reroll (#2142)', () => {
  const deadline = computeAdvisoryConvergenceVerdict(
    baseInputs(),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'maintainer-authorized',
    }),
  );
  assert.equal(deadline.deadline.passed, true);
  assert.match(formatAssertNextActions(deadline), /deadline/);
  assert.match(formatAssertNextActions(deadline), /external-check waiver/);

  const terminal = computeAdvisoryConvergenceVerdict(
    baseInputs(),
    baseOptions(),
  );
  const terminalText = formatAssertNextActions({
    ...terminal,
    ready: false,
    terminal: { ...terminal.terminal, state: 'COPILOT_UNAVAILABLE' },
    waiver: { ...terminal.waiver, mode: 'disabled' },
  });
  assert.match(terminalText, /terminally unavailable/);
  assert.match(terminalText, /Hold for a maintainer/);

  const reroll = formatAssertNextActions({
    ...terminal,
    ready: false,
    sameHeadReroll: { ...terminal.sameHeadReroll, requestable: true },
  });
  assert.match(reroll, /Same-HEAD reroll/);
  assert.match(reroll, /rerun-advisory-convergence/);
});

test('formatAssertNextActions covers indeterminate applicability (#2142)', () => {
  const base = computeAdvisoryConvergenceVerdict(baseInputs(), baseOptions());
  const text = formatAssertNextActions({
    ...base,
    ready: false,
    applicability: {
      scope: 'idd-claimed',
      status: 'indeterminate',
      reason: 'idd-claimed-branch-mismatch',
    },
  });
  assert.match(text, /indeterminate/);
  assert.match(text, /claimed-by/);
  assert.doesNotMatch(text, /external-check waiver/);
});

test('nextActions token catalog is pinned and matches the schema enum (#2143)', () => {
  const tokens = Object.values(ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN).sort();
  assert.deepEqual(
    tokens,
    [
      'ack-suppressed',
      'disposition-posted-items',
      'disposition-threads',
      'hold-deadline',
      'hold-terminal',
      'indeterminate-applicability',
      'request-re-review',
      'request-review',
      'reread-verdict',
      'same-head-reroll',
      'stamped-disposition-suppressed',
      'waiver-deadline',
      'waiver-terminal',
    ].sort(),
  );
  const schemaTokens = (
    SCHEMA as {
      properties: {
        nextActions: {
          items: { properties: { token: { enum: string[] } } };
        };
      };
    }
  ).properties.nextActions.items.properties.token.enum;
  assert.deepEqual([...schemaTokens].sort(), tokens);
});

test('computeAdvisoryConvergenceVerdict: ready nextActions is empty (#2143)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        {
          author: { login: COPILOT_LOGIN },
          submittedAt: RECENT,
          commitId: HEAD,
          itemCount: 0,
          // #3258: a recognized shape -- see the sibling
          // formatAssertNextActions test above for why an empty body no
          // longer fits this "ready" fixture.
          body: MINIMAL_V2_REVIEW_BODY,
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.nextActions, []);
  assert.deepEqual(collectAssertNextActions(verdict), []);
});

test('computeAdvisoryConvergenceVerdict: not-ready nextActions match stderr (#2143)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs(),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.ready, false);
  assert.ok(verdict.nextActions.length > 0);
  const first = verdict.nextActions[0];
  assert.equal(
    first?.token,
    ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.REQUEST_REVIEW,
  );
  assert.ok(first);
  const stderr = formatAssertNextActions(verdict);
  assert.match(stderr, /has not reviewed this PR/);
  for (const line of first.pointer.split('\n')) {
    assert.ok(
      stderr.includes(line),
      `stderr must contain pointer line: ${line}`,
    );
  }
  assert.deepEqual(collectAssertNextActions(verdict), verdict.nextActions);
  assert.doesNotMatch(
    JSON.stringify(verdict.reasons),
    /request-review|nextActions/,
  );
});

test('request-re-review (#4111): a stale head names advisory-wait-state and the caller mapping', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.found, true);
  assert.equal(verdict.review.matchesHead, false);
  const item = collectAssertNextActions(verdict).find(
    (candidate) =>
      candidate.token ===
      ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.REQUEST_RE_REVIEW,
  );
  assert.ok(item, 'a stale head yields a request-re-review item');
  const { summary } = item;
  assert.doesNotMatch(summary, /\n/, 'the summary stays one line');
  assert.doesNotMatch(summary, /Request a re-review of the current HEAD/);
  for (const phrase of [
    'node scripts/advisory-wait-state.mjs --pr 1234 --claim-id <claim-id> --agent-id <agent-id>',
    '"Caller mapping" table of idd-advisory-wait.instructions.md',
    'D4, E14 and F2 read outcome; F3 reads f3Outcome when helper output is valid',
    '--trusted-marker-logins "<trusted-login-1>,<trusted-login-2>"',
    'RECOVERY_NEEDED never means a new request',
    'E14: post the AW3-R recovery marker and poll',
    'D4: exit CI-wait to E1',
    'D4: SATISFIED with lastCopilotCommit equal to the head means rerun idd-advisory-convergence',
    'node scripts/rerun-advisory-convergence.mjs --pr 1234 --apply',
    'node scripts/rerun-advisory-convergence.mjs --pr 1234 --refresh-latest --apply',
    'For D4, E14 and F2, an elapsed-window SATISFIED first consults staleRequestRecovery (AW3-S)',
    'cap-exhausted routes as CAP_EXHAUSTED',
  ]) {
    assert.ok(summary.includes(phrase), `summary must include: ${phrase}`);
  }
});

test('writeAdvisoryConvergenceCliOutput writes guidance before JSON (#2142)', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs(),
    baseOptions(),
  );
  assert.equal(verdict.ready, false);
  let stdout = '';
  let stderr = '';
  writeAdvisoryConvergenceCliOutput(verdict, {
    emitGuidance: true,
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
    env: {},
  });
  assert.match(stderr, /Next action/);
  assert.match(stderr, /has not reviewed this PR/);
  const parsed = JSON.parse(stdout) as { ready: boolean; reasons: string[] };
  assert.equal(parsed.ready, false);
  assert.ok(parsed.reasons.length > 0);
  assert.doesNotMatch(stdout, /Next action/);

  let actionsErr = '';
  writeAdvisoryConvergenceCliOutput(verdict, {
    emitGuidance: true,
    stdout: { write: () => undefined },
    stderr: {
      write: (chunk) => {
        actionsErr += chunk;
      },
    },
    env: { GITHUB_ACTIONS: 'true' },
  });
  assert.match(actionsErr, /::notice::/);

  let reportErr = '';
  writeAdvisoryConvergenceCliOutput(verdict, {
    emitGuidance: false,
    stdout: { write: () => undefined },
    stderr: {
      write: (chunk) => {
        reportErr += chunk;
      },
    },
    env: { GITHUB_ACTIONS: 'true' },
  });
  assert.equal(reportErr, '');
});

test('retryTransientGhFailure retries a status-less (transport-level) failure, then succeeds (#2459)', () => {
  let calls = 0;
  const result = retryTransientGhFailure(
    () => {
      calls += 1;
      if (calls < 2) {
        throw new Error('unexpected end of JSON input');
      }
      return 'ok';
    },
    { sleep: () => undefined },
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
});

test('retryTransientGhFailure does not retry a paginated response-limit failure, even wrapped (#3597)', () => {
  const limitError = Object.assign(
    new Error('paginated gh api response exceeded 8388608 bytes'),
    { name: 'GhPaginatedResponseLimitError' },
  );
  for (const thrown of [
    limitError,
    new Error('changed files read failed', { cause: limitError }),
  ]) {
    let calls = 0;
    assert.throws(
      () =>
        retryTransientGhFailure(
          () => {
            calls += 1;
            throw thrown;
          },
          { sleep: () => undefined },
        ),
      (error: unknown) => error === thrown,
    );
    assert.equal(calls, 1);
  }
});

test('retryTransientGhFailure retries a 5xx failure, then succeeds (#2459)', () => {
  let calls = 0;
  const result = retryTransientGhFailure(
    () => {
      calls += 1;
      if (calls < 2) {
        throw Object.assign(new Error('gh: Service Unavailable (HTTP 503)'), {
          stderr: 'gh: Service Unavailable (HTTP 503)',
        });
      }
      return 'ok';
    },
    { sleep: () => undefined },
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
});

test('retryTransientGhFailure rethrows a definitive 4xx immediately, without retrying (#2459)', () => {
  let calls = 0;
  const notFound = Object.assign(new Error('gh: Not Found (HTTP 404)'), {
    stderr: 'gh: Not Found (HTTP 404)',
  });
  assert.throws(
    () =>
      retryTransientGhFailure(() => {
        calls += 1;
        throw notFound;
      }),
    notFound,
  );
  assert.equal(calls, 1);
});

test('retryTransientGhFailure exhausts bounded attempts and rethrows the final error unchanged (#2459)', () => {
  let calls = 0;
  let lastError: Error | undefined;
  let caught: unknown;
  try {
    retryTransientGhFailure(
      () => {
        calls += 1;
        lastError = new Error(`persistent transport failure ${calls}`);
        throw lastError;
      },
      { sleep: () => undefined },
    );
    assert.fail('expected retryTransientGhFailure to throw');
  } catch (error) {
    caught = error;
  }
  // Bounded to 3 attempts total, and the rethrown error is the exact same
  // instance the final attempt threw (fail-closed, never re-wrapped).
  assert.equal(calls, 3);
  assert.equal(caught, lastError);
});

test(
  'verifySelfReferentialBootstrapWaiverRun stays exported and behaves ' +
    'identically for the cross-module caller added by ' +
    'kurone-kito/idd-skill#2911 (pre-merge-readiness.mts reuses this ' +
    'exact function rather than reimplementing it -- a rename or ' +
    'signature change here would silently break that import without a ' +
    'pin like this one)',
  () => {
    assert.equal(typeof verifySelfReferentialBootstrapWaiverRun, 'function');
    const expected = {
      path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
      headSha: HEAD,
      repositoryFullName: 'kurone-kito/idd-skill',
    };
    assert.equal(
      verifySelfReferentialBootstrapWaiverRun(
        {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          headSha: HEAD,
          repositoryFullName: 'kurone-kito/idd-skill',
          event: 'pull_request_target',
        },
        expected,
      ),
      true,
    );
    // A mismatched head SHA (the forged-citation shape #2911's decisive
    // finding is about) must still fail closed through this same export.
    assert.equal(
      verifySelfReferentialBootstrapWaiverRun(
        {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          headSha: OTHER_SHA,
          repositoryFullName: 'kurone-kito/idd-skill',
          event: 'pull_request_target',
        },
        expected,
      ),
      false,
    );
  },
);

// --- 9f. Previously missed items that name a file or line (#3942) -----------
//
// A cited item needs its own stamped disposition (`**Accepted**` or the
// recorded-deferral form). A citation-free item keeps the review-ack rule.

const CITED_PREVIOUSLY_MISSED_BODY = [
  '<!-- ccr-overview-v2 -->',
  '<details>',
  '<summary><strong>Previously missed (1)</strong></summary>',
  '',
  '<details>',
  '<summary>Keep the gate fail-closed</summary>',
  '',
  '`src/scripts/review-clause.mts:12`',
  '',
  'The clause must stay fail-closed.',
  '</details>',
  '</details>',
].join('\n');

const CITATION_FREE_PREVIOUSLY_MISSED_BODY = [
  '<!-- ccr-overview-v2 -->',
  '<details>',
  '<summary><strong>Previously missed (1)</strong></summary>',
  '',
  '<details>',
  '<summary>Rename the helper</summary>',
  '',
  'The name reads poorly next to the neighbouring helper.',
  '</details>',
  '</details>',
].join('\n');

const DISPOSITION_AFTER_REVIEW = '2026-07-11T10:30:00Z';
const STAMP = '<!-- idd-skill-review-reply -->';

function citedDispositionComment(overrides: {
  body?: string;
  login?: string;
  createdAt?: string;
  lastEditedAt?: string | null;
}) {
  return {
    author: { login: overrides.login ?? TRUSTED },
    body: overrides.body ?? `**Accepted**: fixed in the PR.\n${STAMP}`,
    createdAt: overrides.createdAt ?? DISPOSITION_AFTER_REVIEW,
    lastEditedAt: overrides.lastEditedAt ?? null,
  };
}

function convergedWith(
  body: string,
  comments: ReturnType<typeof citedDispositionComment>[],
): boolean {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [copilotReview({ itemCount: 0, body })],
      comments,
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  return verdict.converged;
}

test('Previously missed (#3942): a cited item cleared by a stamped deferral reply converges', () => {
  assert.equal(
    convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [
      citedDispositionComment({
        body:
          '**Rejected** — deferred to follow-up issue #3950 (review-fix-loop-cutoff): outside this change.\n' +
          STAMP,
      }),
    ]),
    true,
  );
});

test('Previously missed (#3942): a citation-free item still converges on a trusted review-ack alone', () => {
  assert.equal(
    convergedWith(CITATION_FREE_PREVIOUSLY_MISSED_BODY, [
      {
        author: { login: TRUSTED },
        body: `review-ack: ${AGENT_ID} ${HEAD} ${DISPOSITION_AFTER_REVIEW}`,
        createdAt: DISPOSITION_AFTER_REVIEW,
        lastEditedAt: null,
      },
    ]),
    true,
  );
});

test('Previously missed (#3942): a disposition does not count before the review, without the stamp, edited, or from an untrusted author', () => {
  const beforeReview = citedDispositionComment({
    createdAt: '2026-07-01T00:00:00Z',
  });
  const unstamped = citedDispositionComment({
    body: '**Accepted**: fixed in the PR.',
  });
  const edited = citedDispositionComment({
    lastEditedAt: '2026-07-12T00:00:00Z',
  });
  const untrusted = citedDispositionComment({ login: 'someone-else' });
  for (const comment of [beforeReview, unstamped, edited, untrusted]) {
    assert.equal(convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [comment]), false);
  }
});

test('Previously missed (#3942): a disposition posted in the same second as the review does not count', () => {
  assert.equal(
    convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [
      citedDispositionComment({ createdAt: RECENT }),
    ]),
    false,
  );
});

test('Previously missed (#3942): a stamped **Accepted.** reply counts like **Accepted**', () => {
  assert.equal(
    convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [
      citedDispositionComment({
        body: `**Accepted.** Fixed in the PR.\n${STAMP}`,
      }),
    ]),
    true,
  );
});

test('Previously missed (#3942): a stamped Rejected reply with a cited file counts as the disposition', () => {
  assert.equal(
    convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [
      citedDispositionComment({
        body: `**Rejected** — the claim is contradicted by \`src/scripts/review-clause.mts:448\`.\n${STAMP}`,
      }),
    ]),
    true,
  );
});

test('Previously missed (#3942): a stamped Rejected reply without evidence does not count', () => {
  assert.equal(
    convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [
      citedDispositionComment({ body: `**Rejected** — I disagree.\n${STAMP}` }),
    ]),
    false,
  );
});

test('Previously missed (#3942): a Rejected reply whose only evidence is a dotted identifier does not count', () => {
  assert.equal(
    convergedWith(CITED_PREVIOUSLY_MISSED_BODY, [
      citedDispositionComment({
        body: `**Rejected** — the value is \`obj.id\`.\n${STAMP}`,
      }),
    ]),
    false,
  );
});

// --- 9g. Stamped-disposition next action (#4007) -----------------------------
//
// A cited suppressed item (#3942) gets its own stamped-disposition next action.
// The review-ack instruction is named only for citation-free items, and only
// while no valid review-ack covers them yet.

const MIXED_PREVIOUSLY_MISSED_BODY = [
  '<!-- ccr-overview-v2 -->',
  '<details>',
  '<summary><strong>Previously missed (2)</strong></summary>',
  '',
  '<details>',
  '<summary>Keep the gate fail-closed</summary>',
  '',
  '`src/scripts/review-clause.mts:12`',
  '',
  'The clause must stay fail-closed.',
  '</details>',
  '',
  '<details>',
  '<summary>Rename the helper</summary>',
  '',
  'The name reads poorly next to the neighbouring helper.',
  '</details>',
  '</details>',
].join('\n');

/** Non-ready catalog for a review body, so the next-action branches run. */
function nextActionsFor(
  body: string,
  comments: ReturnType<typeof citedDispositionComment>[] = [],
  options: {
    prNumber?: number;
    triageRecord?: 'off' | 'record' | 'enforce';
  } = {},
) {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      prNumber: options.prNumber ?? 1234,
      reviews: [copilotReview({ itemCount: 0, body })],
      comments,
    }),
    baseOptions({ triageRecord: options.triageRecord }),
  );
  assertValidVerdict(verdict);
  const forced = { ...verdict, ready: false };
  return {
    verdict,
    items: collectAssertNextActions(forced, {
      triageRecord: options.triageRecord,
    }),
    text: formatAssertNextActions(forced, {
      triageRecord: options.triageRecord,
    }),
  };
}

function tokensOf(items: { token: string }[]): string[] {
  return items.map((item) => item.token);
}

test('disposition pointers include triage placeholders only for record and enforce', () => {
  const postedItemsFor = (triageRecord: 'off' | 'record' | 'enforce') => {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({
        prNumber: 42,
        reviews: [copilotReview({ itemCount: 2 })],
      }),
      baseOptions({ triageRecord }),
    );
    assertValidVerdict(verdict);
    const action = verdict.nextActions.find(
      (item) =>
        item.token ===
        ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_POSTED_ITEMS,
    );
    assert.ok(action);
    return {
      verdict,
      action,
      text: formatAssertNextActions(verdict, { triageRecord }),
    };
  };

  const postedOff = postedItemsFor('off');
  assert.equal(
    postedOff.action.pointer,
    'node scripts/resolve-review-thread.mjs --pr 42 --comment-id <id> --body "**Accepted** — …" --claim-issue <n> --claim-id <id> --apply',
  );
  for (const triageRecord of ['record', 'enforce'] as const) {
    const posted = postedItemsFor(triageRecord);
    const bodyPointer =
      triageRecord === 'enforce'
        ? '--body "<reply-body>"'
        : '--body "**Accepted** — …"';
    assert.equal(
      posted.action.pointer,
      `node scripts/resolve-review-thread.mjs --pr 42 --comment-id <id> ${bodyPointer} --claim-issue <n> --claim-id <id> --tier <tier> --urgency <urgency> --apply`,
    );
    assert.match(posted.action.summary, /--tier from low, medium, or high/);
    assert.match(
      posted.action.summary,
      /--urgency from very-low, low, medium, or high/,
    );
    assert.ok(posted.text.includes(posted.action.pointer));
    if (triageRecord === 'enforce') {
      assert.match(
        posted.text,
        /For enforce, first run node scripts\/resolve-review-thread\.mjs --pr 42 --tier <tier> --urgency <urgency>/,
      );
      assert.match(
        posted.text,
        /If it reports defer, use the E5 \*\*Rejected\*\* deferred-follow-up reply; add --override "<reason>" to an Accepted reply only when justified/u,
      );
    }
  }

  const stampedOff = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY, [], {
    prNumber: 42,
    triageRecord: 'off',
  }).items.find(
    (item) =>
      item.token ===
      ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.STAMPED_DISPOSITION_SUPPRESSED,
  );
  assert.equal(
    stampedOff?.pointer,
    'node scripts/resolve-review-thread.mjs --pr 42 --review-id <review-id> --item-title "<item-title>" --body "<reply-body>" --claim-issue <claim-issue> --claim-id <claim-id> --apply',
  );

  for (const triageRecord of ['record', 'enforce'] as const) {
    const stamped = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY, [], {
      prNumber: 42,
      triageRecord,
    });
    const action = stamped.items.find(
      (item) =>
        item.token ===
        ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.STAMPED_DISPOSITION_SUPPRESSED,
    );
    assert.ok(action);
    assert.equal(
      action.pointer,
      'node scripts/resolve-review-thread.mjs --pr 42 --review-id <review-id> --item-title "<item-title>" --body "<reply-body>" --claim-issue <claim-issue> --claim-id <claim-id> --tier <tier> --urgency <urgency> --apply',
    );
    assert.match(action.summary, /--tier from low, medium, or high/);
    assert.match(
      action.summary,
      /--urgency from very-low, low, medium, or high/,
    );
    assert.ok(stamped.text.includes(action.pointer));
    if (triageRecord === 'enforce') {
      assert.match(
        stamped.text,
        /For enforce, first run node scripts\/resolve-review-thread\.mjs --pr 42 --tier <tier> --urgency <urgency>/,
      );
    }
  }
});

test('disposition pointer under the normalized empty-config default carries the triage flags (#4854)', () => {
  // The mode is read from the normalized policy, not written as a literal, so
  // a change to the distributed default in POLICY_DEFAULTS changes what this
  // pointer test sees.
  const normalized = normalizePolicyConfig({}).critiqueLoop.triageRecord;
  assert.equal(normalized, 'record');
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      prNumber: 42,
      reviews: [copilotReview({ itemCount: 2 })],
    }),
    baseOptions({ triageRecord: normalized }),
  );
  assertValidVerdict(verdict);
  const action = verdict.nextActions.find(
    (item) =>
      item.token ===
      ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.DISPOSITION_POSTED_ITEMS,
  );
  assert.ok(action);
  assert.equal(
    action.pointer,
    'node scripts/resolve-review-thread.mjs --pr 42 --comment-id <id> --body "**Accepted** — …" --claim-issue <n> --claim-id <id> --tier <tier> --urgency <urgency> --apply',
  );
  assert.ok(
    formatAssertNextActions(verdict, { triageRecord: normalized }).includes(
      action.pointer,
    ),
  );

  // The stamped-disposition pointer carries the same triage flags.
  const stamped = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY, [], {
    prNumber: 42,
    triageRecord: normalized,
  }).items.find(
    (item) =>
      item.token ===
      ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.STAMPED_DISPOSITION_SUPPRESSED,
  );
  assert.equal(
    stamped?.pointer,
    'node scripts/resolve-review-thread.mjs --pr 42 --review-id <review-id> --item-title "<item-title>" --body "<reply-body>" --claim-issue <claim-issue> --claim-id <claim-id> --tier <tier> --urgency <urgency> --apply',
  );
});

test('stamped disposition (#4007): cited-only items name the stamped reply, not a review-ack', () => {
  const { verdict, items, text } = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY);
  assert.deepEqual(verdict.review.suppressedCitation, {
    citedCount: 1,
    citationFreeCount: 0,
    citedDispositionsSatisfied: false,
    reviewAckValid: false,
  });
  assert.ok(tokensOf(items).includes('stamped-disposition-suppressed'));
  assert.ok(!tokensOf(items).includes('ack-suppressed'));
  assert.match(text, /Accepted/);
  assert.doesNotMatch(text, /--type review-ack/);
});

test('stamped disposition (#4063): the pointer names the body-item helper and the guidance follows on its own lines', () => {
  const { verdict, items, text } = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY);
  const item = items.find(
    (entry) => entry.token === 'stamped-disposition-suppressed',
  );
  assert.ok(item);
  assert.match(item.pointer, /^node scripts\/resolve-review-thread\.mjs /);
  for (const flag of [
    '--pr',
    '--review-id',
    '--item-title',
    '--body',
    '--claim-issue',
    '--claim-id',
    '--apply',
  ]) {
    assert.ok(item.pointer.includes(flag), flag);
  }
  assert.doesNotMatch(item.pointer, /gh pr comment/);
  assert.doesNotMatch(text, /gh pr comment/);
  assert.match(text, /opens with \*\*Accepted\*\*/);
  assert.match(text, /A review-ack does not cover these\./);
  // The structured summary stays one line and ends with the pointer. It
  // carries the unsupported-case instruction, which structured consumers
  // and the ::notice:: line both read.
  assert.doesNotMatch(item.summary, /\n/);
  assert.doesNotMatch(item.summary, /--claimless/);
  assert.ok(item.summary.endsWith(item.pointer));
  assert.match(
    item.summary,
    /A cited item outside a Previously missed section .* has no helper path: report it to the operator and do not answer it with a direct PR comment\. The <review-id> is the numeric REST id of review /,
  );
  // The summary maps the verdict's GraphQL node id to the REST id that
  // --review-id takes, so the lookup is runnable from the verdict alone.
  const reviewNodeId = verdict.review.reviewId ?? '<review-node-id>';
  assert.ok(
    item.summary.includes(
      `of review ${reviewNodeId}; find it with gh api repos/<owner>/<repo>/pulls/`,
    ),
  );
  assert.ok(item.summary.includes(`node_id == "${reviewNodeId}") | .id'.`));
  // The text formatter prints the pointer at the end of its bullet line,
  // with the flag guidance on the lines directly below it.
  const lines = text.split('\n');
  const pointerAt = lines.findIndex((line) => line.includes(item.pointer));
  assert.ok(pointerAt >= 0);
  assert.ok(lines[pointerAt].endsWith(item.pointer));
  assert.match(
    lines[pointerAt + 1] ?? '',
    /^ {2}For a PR with no linked issue, .* --claimless \(#2616\)\.$/,
  );
  assert.match(
    lines[pointerAt + 2] ?? '',
    /^ {2}For a cited title that repeats within one review, .* --item-index <n> immediately before --apply\.$/,
  );
  assert.match(
    lines[pointerAt + 3] ?? '',
    /^ {2}A cited item outside a Previously missed section has no helper path: .* do not answer it with a direct PR comment\.$/,
  );
});

test('stamped disposition (#4007): mixed items name the stamped reply first, then a citation-free ack', () => {
  const { verdict, items, text } = nextActionsFor(MIXED_PREVIOUSLY_MISSED_BODY);
  assert.equal(verdict.review.suppressedCount, 2);
  assert.deepEqual(verdict.review.suppressedCitation, {
    citedCount: 1,
    citationFreeCount: 1,
    citedDispositionsSatisfied: false,
    reviewAckValid: false,
  });
  const ordered = tokensOf(items);
  assert.ok(
    ordered.indexOf('stamped-disposition-suppressed') <
      ordered.indexOf('ack-suppressed'),
  );
  assert.ok(ordered.includes('ack-suppressed'));
  const ack = items.find((item) => item.token === 'ack-suppressed');
  assert.match(
    ack?.summary ?? '',
    /reports 1 citation-free suppressed comment/,
  );
  assert.ok(
    text.indexOf('name a file or line') < text.indexOf('--type review-ack'),
  );
});

test('stamped disposition (#4007): a valid review-ack drops the ack item but keeps the stamped one', () => {
  const ackComment = {
    author: { login: TRUSTED },
    body: `review-ack: ${AGENT_ID} ${HEAD} ${DISPOSITION_AFTER_REVIEW}`,
    createdAt: DISPOSITION_AFTER_REVIEW,
    lastEditedAt: null,
  };
  const { verdict, items, text } = nextActionsFor(
    MIXED_PREVIOUSLY_MISSED_BODY,
    [ackComment],
  );
  assert.equal(verdict.review.suppressedCitation.reviewAckValid, true);
  assert.ok(tokensOf(items).includes('stamped-disposition-suppressed'));
  assert.ok(!tokensOf(items).includes('ack-suppressed'));
  assert.doesNotMatch(text, /--type review-ack/);
});

test('stamped disposition (#4007): citation-free-only keeps the existing review-ack wording', () => {
  const { verdict, items } = nextActionsFor(
    CITATION_FREE_PREVIOUSLY_MISSED_BODY,
  );
  assert.equal(verdict.review.suppressedCount, 1);
  assert.equal(verdict.review.suppressedCitation.citationFreeCount, 1);
  assert.ok(!tokensOf(items).includes('stamped-disposition-suppressed'));
  const ack = items.find((item) => item.token === 'ack-suppressed');
  assert.match(
    ack?.summary ?? '',
    /^Latest copilot review reports 1 suppressed comment\(s\)\. After reading the review body, post a trusted review-ack if they are handled: /,
  );
});

test('stamped disposition (#4007): stamped cited items clear the stamped next action', () => {
  const { verdict, items } = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY, [
    citedDispositionComment({}),
  ]);
  assert.equal(
    verdict.review.suppressedCitation.citedDispositionsSatisfied,
    true,
  );
  assert.ok(!tokensOf(items).includes('stamped-disposition-suppressed'));
  assert.ok(!tokensOf(items).includes('ack-suppressed'));
});

test('stamped disposition (#4007): a count the body cannot split counts every item as cited', () => {
  const { verdict, items } = nextActionsFor(
    CITED_PREVIOUSLY_MISSED_BODY.replace(
      'Previously missed (1)',
      'Previously missed (2)',
    ),
  );
  assert.equal(verdict.review.suppressedCount, 2);
  assert.equal(verdict.review.suppressedCitation.citedCount, 2);
  assert.equal(verdict.review.suppressedCitation.citationFreeCount, 0);
  assert.ok(tokensOf(items).includes('stamped-disposition-suppressed'));
  assert.ok(!tokensOf(items).includes('ack-suppressed'));
});

test('stamped disposition (#4007): a valid review-ack also drops the citation-free ack item', () => {
  const ackComment = {
    author: { login: TRUSTED },
    body: `review-ack: ${AGENT_ID} ${HEAD} ${DISPOSITION_AFTER_REVIEW}`,
    createdAt: DISPOSITION_AFTER_REVIEW,
    lastEditedAt: null,
  };
  const { verdict, items, text } = nextActionsFor(
    CITATION_FREE_PREVIOUSLY_MISSED_BODY,
    [ackComment],
  );
  assert.equal(verdict.review.suppressedCitation.reviewAckValid, true);
  assert.ok(!tokensOf(items).includes('ack-suppressed'));
  assert.ok(!tokensOf(items).includes('stamped-disposition-suppressed'));
  assert.doesNotMatch(text, /review-ack/);
});

test('stamped disposition (#4007): with cited items stamped, only the citation-free ack item remains', () => {
  const { verdict, items } = nextActionsFor(MIXED_PREVIOUSLY_MISSED_BODY, [
    citedDispositionComment({}),
  ]);
  assert.equal(
    verdict.review.suppressedCitation.citedDispositionsSatisfied,
    true,
  );
  assert.ok(!tokensOf(items).includes('stamped-disposition-suppressed'));
  const ack = items.find((item) => item.token === 'ack-suppressed');
  assert.match(
    ack?.summary ?? '',
    /reports 1 citation-free suppressed comment\(s\)/,
  );
});

test('stamped disposition (#4007): a Rejected reply without a file or line leaves the stamped item open', () => {
  const { verdict, items } = nextActionsFor(CITED_PREVIOUSLY_MISSED_BODY, [
    citedDispositionComment({
      body: `**Rejected**: false positive.\n${STAMP}`,
    }),
  ]);
  assert.equal(
    verdict.review.suppressedCitation.citedDispositionsSatisfied,
    false,
  );
  assert.ok(tokensOf(items).includes('stamped-disposition-suppressed'));
});

test('stamped disposition (#4007): the GitHub notice leads with the stamped item', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body: MIXED_PREVIOUSLY_MISSED_BODY }),
      ],
    }),
    baseOptions(),
  );
  assert.equal(verdict.ready, false);
  let stderr = '';
  writeAdvisoryConvergenceCliOutput(verdict, {
    emitGuidance: true,
    stdout: { write: () => undefined },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
    env: { GITHUB_ACTIONS: 'true' },
  });
  const notice = stderr
    .split('\n')
    .find((line) => line.startsWith('::notice::'));
  assert.match(notice ?? '', /name a file or line/);
});

// --- #3944: a stale head polls only when a Copilot re-review was requested ---

test('isSoleStaleHeadCopilotReviewReason: true for a stale head with no other reason', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
    baseOptions(),
  );
  assert.equal(verdict.pending, true);
  assert.equal(verdict.review.found, true);
  assert.equal(isSoleStaleHeadCopilotReviewReason(verdict), true);
  assert.equal(isSoleCopilotNotReviewedYetReason(verdict), false);
});

test('isSoleStaleHeadCopilotReviewReason: false when the verdict is ready', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview()] }),
    baseOptions(),
  );
  assert.equal(verdict.ready, true);
  assert.equal(isSoleStaleHeadCopilotReviewReason(verdict), false);
});

test('isSoleStaleHeadCopilotReviewReason: false when the bot has never reviewed', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [] }),
    baseOptions(),
  );
  assert.equal(isSoleStaleHeadCopilotReviewReason(verdict), false);
});

test('isSoleStaleHeadCopilotReviewReason: false when an unrelated reason accompanies the stale one', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'disabled',
    }),
  );
  assert.ok(verdict.reasons.length > 1);
  assert.equal(isSoleStaleHeadCopilotReviewReason(verdict), false);
});

test('runAdvisoryConvergenceWithPoll: a stale head whose re-review was requested polls until the review lands', () => {
  const requestedFor: string[] = [];
  const { deps, collectCalls } = pollDepsFor(
    [
      baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
      baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] }),
      baseInputs({ reviews: [copilotReview()] }),
    ],
    baseOptions(),
  );
  deps.copilotReviewRequestCoversHead = (_argv, prHeadSha) => {
    requestedFor.push(prHeadSha);
    return true;
  };
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    {
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
      pollIntervalMs: 7_500,
      sleep,
      now,
    },
  );
  assert.equal(verdict?.ready, true);
  assert.equal(exitCode, 0);
  // 1 initial collection + 2 re-checks; the review lands on the third.
  assert.equal(collectCalls(), 3);
  assert.equal(calls(), 2);
  // The timeline is read once for the head, not once per tick.
  assert.deepEqual(requestedFor, [HEAD]);
});

test('runAdvisoryConvergenceWithPoll: a stale head whose re-review never lands fails once the 10-minute ceiling is reached', () => {
  const { deps } = pollDepsFor(
    [baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] })],
    baseOptions(),
  );
  deps.copilotReviewRequestCoversHead = () => true;
  const { sleep, now, sleptMs } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    {
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
      pollIntervalMs: 7_500,
      sleep,
      now,
    },
  );
  assert.equal(verdict?.ready, false);
  assert.equal(exitCode, 1);
  assert.ok(
    verdict?.reasons.some((reason) =>
      reason.includes('does not cover current HEAD'),
    ),
  );
  assert.equal(
    sleptMs().reduce((total, ms) => total + ms, 0),
    600_000,
  );
});

test('runAdvisoryConvergenceWithPoll: a stale head with no re-review request fails at once', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] })],
    baseOptions(),
  );
  deps.copilotReviewRequestCoversHead = () => false;
  const { sleep, now, calls } = fakeClock();
  const { exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    {
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
      pollIntervalMs: 7_500,
      sleep,
      now,
    },
  );
  assert.equal(exitCode, 1);
  assert.equal(collectCalls(), 1);
  assert.equal(calls(), 0);
});

test('runAdvisoryConvergenceWithPoll: a stale head without the request check configured fails at once', () => {
  const { deps, collectCalls } = pollDepsFor(
    [baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] })],
    baseOptions(),
  );
  const { sleep, now, calls } = fakeClock();
  const { exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    {
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
      pollIntervalMs: 7_500,
      sleep,
      now,
    },
  );
  assert.equal(exitCode, 1);
  assert.equal(collectCalls(), 1);
  assert.equal(calls(), 0);
});

test('runAdvisoryConvergenceWithPoll: a stale head with an extra blocking reason never consults the request check', () => {
  const { deps } = pollDepsFor(
    [baseInputs({ reviews: [copilotReview({ commitId: OTHER_SHA })] })],
    baseOptions({
      headCommittedAt: OLD,
      headObservedAt: OLD,
      waiverMode: 'disabled',
    }),
  );
  let consulted = false;
  deps.copilotReviewRequestCoversHead = () => {
    consulted = true;
    return true;
  };
  const { sleep, now, calls } = fakeClock();
  const { verdict, exitCode } = runAdvisoryConvergenceWithPoll(
    ['--pr', '1234', '--assert'],
    deps,
    {
      maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
      pollIntervalMs: 7_500,
      sleep,
      now,
    },
  );
  assert.ok((verdict?.reasons.length ?? 0) > 1);
  assert.equal(exitCode, 1);
  assert.equal(consulted, false);
  assert.equal(calls(), 0);
});

test('DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS is the 10-minute ceiling #3944 decided', () => {
  assert.equal(DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS, 600_000);
});

// --- #3944: the production request-coverage reader ---

function timelineGhStub(events: unknown[]): string {
  return [
    "const joined = process.argv.join(' ');",
    'if (/\\/issues\\/[0-9]+\\/timeline/.test(joined)) {',
    `  process.stdout.write(${JSON.stringify(JSON.stringify(events))} + '\\n');`,
    '  process.exit(0);',
    '}',
    "process.stderr.write('unexpected gh call: ' + joined + '\\n');",
    'process.exit(1);',
  ].join('\n');
}

const REQUESTED_COPILOT_LOGIN = 'copilot-pull-request-reviewer[bot]';
const REPO_ARGV = ['--pr', '1234', '--owner', 'o', '--repo', 'r'];

test('createCopilotRequestCoverage: true when a Copilot review was requested after the head commit', () => {
  const restore = stubExecutable(
    'gh',
    timelineGhStub([
      { event: 'committed', sha: HEAD },
      {
        event: 'review_requested',
        requested_reviewer: { login: REQUESTED_COPILOT_LOGIN },
      },
    ]),
  );
  try {
    const covers = createCopilotRequestCoverage();
    assert.equal(
      covers(REPO_ARGV, HEAD, 'copilot-pull-request-reviewer'),
      true,
    );
  } finally {
    restore();
  }
});

test('createCopilotRequestCoverage: false when the request came before the head commit', () => {
  const restore = stubExecutable(
    'gh',
    timelineGhStub([
      {
        event: 'review_requested',
        requested_reviewer: { login: REQUESTED_COPILOT_LOGIN },
      },
      { event: 'committed', sha: HEAD },
    ]),
  );
  try {
    const covers = createCopilotRequestCoverage();
    assert.equal(
      covers(REPO_ARGV, HEAD, 'copilot-pull-request-reviewer'),
      false,
    );
  } finally {
    restore();
  }
});

test('createCopilotRequestCoverage: false when no Copilot review was requested at all', () => {
  const restore = stubExecutable(
    'gh',
    timelineGhStub([{ event: 'committed', sha: HEAD }]),
  );
  try {
    const covers = createCopilotRequestCoverage();
    assert.equal(
      covers(REPO_ARGV, HEAD, 'copilot-pull-request-reviewer'),
      false,
    );
  } finally {
    restore();
  }
});

test('createCopilotRequestCoverage: false when the timeline read fails, so the stale-head failure stands', () => {
  const restore = stubExecutable(
    'gh',
    "process.stderr.write('HTTP 500\\n');\nprocess.exit(1);",
  );
  try {
    const covers = createCopilotRequestCoverage();
    assert.equal(
      covers(REPO_ARGV, HEAD, 'copilot-pull-request-reviewer'),
      false,
    );
  } finally {
    restore();
  }
});

test('createCopilotRequestCoverage: false without a resolvable repository, and makes no gh call', () => {
  const covers = createCopilotRequestCoverage(() => ({ owner: '', repo: '' }));
  assert.equal(
    covers(['--pr', '1234'], HEAD, 'copilot-pull-request-reviewer'),
    false,
  );
});

test('createCopilotRequestCoverage: resolves the repository from the checkout when argv omits it', () => {
  const restore = stubExecutable(
    'gh',
    timelineGhStub([
      { event: 'committed', sha: HEAD },
      {
        event: 'review_requested',
        requested_reviewer: { login: REQUESTED_COPILOT_LOGIN },
      },
    ]),
  );
  try {
    const covers = createCopilotRequestCoverage(() => ({
      owner: 'o',
      repo: 'r',
    }));
    assert.equal(
      covers(['--pr', '1234'], HEAD, 'copilot-pull-request-reviewer'),
      true,
    );
  } finally {
    restore();
  }
});

// --- 9g. Advisory-wait helper agrees with the gate on cited items (#4070) ---
//
// The advisory-wait helper's `outcome` and `f3Outcome` must not report
// SATISFIED for a same-head review whose cited suppressed items the gate
// rejects. These fixtures feed the helper and the gate the same review and
// the same comments, so the two cannot drift apart unnoticed.

function restCopilotReview(body: string, commitId: string = HEAD) {
  return {
    user: { login: COPILOT_LOGIN, type: 'Bot' },
    body,
    commit_id: commitId,
    submitted_at: RECENT,
  };
}

function helperSummary(
  body: string,
  comments: ReturnType<typeof citedDispositionComment>[],
  reviewCommitId: string = HEAD,
) {
  return buildAdvisoryWaitSummary(
    {
      prHeadSha: HEAD,
      reviews: [restCopilotReview(body, reviewCommitId)],
      requestedReviewers: [],
      timelineEvents: [],
      comments,
    },
    { now: NOW, trustedMarkerLogins: [TRUSTED] },
  );
}

function gateVerdictFor(
  body: string,
  comments: ReturnType<typeof citedDispositionComment>[],
  reviewCommitId: string = HEAD,
) {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body, commitId: reviewCommitId }),
      ],
      comments,
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  return verdict;
}

const PARITY_CASES: {
  label: string;
  comments: ReturnType<typeof citedDispositionComment>[];
}[] = [
  { label: 'no reply to the cited item', comments: [] },
  {
    label: 'Rejected reply that names no file or line (the #4030 shape)',
    comments: [
      citedDispositionComment({
        body: `**Rejected** — out of scope for this change.\n${STAMP}`,
      }),
    ],
  },
  {
    label: 'Accepted reply posted before the review',
    comments: [citedDispositionComment({ createdAt: '2026-07-01T00:00:00Z' })],
  },
  {
    label: 'Accepted reply without the review-reply stamp',
    comments: [
      citedDispositionComment({ body: '**Accepted**: fixed in the PR.' }),
    ],
  },
  {
    label: 'Accepted reply with the review-reply stamp',
    comments: [citedDispositionComment({})],
  },
  {
    label: 'Accepted reply that carries a pending-decision paragraph (#4306)',
    comments: [
      citedDispositionComment({
        body: `**Accepted** (part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the rest is open.\n${STAMP}`,
      }),
    ],
  },
  {
    label: 'recorded-deferral reply with the review-reply stamp',
    comments: [
      citedDispositionComment({
        body:
          '**Rejected** — deferred to follow-up issue #3950 (review-fix-loop-cutoff): outside this change.\n' +
          STAMP,
      }),
    ],
  },
  {
    label: 'Rejected reply that names the file it rejects',
    comments: [
      citedDispositionComment({
        body: `**Rejected** — intentional, see \`src/scripts/review-clause.mts:12\`.\n${STAMP}`,
      }),
    ],
  },
];

for (const { label, comments } of PARITY_CASES) {
  test(`cited-item parity (#4070): ${label} -> helper and gate agree`, () => {
    const verdict = gateVerdictFor(CITED_PREVIOUSLY_MISSED_BODY, comments);
    const summary = helperSummary(CITED_PREVIOUSLY_MISSED_BODY, comments);
    const gateCited =
      verdict.review.suppressedCitation.citedDispositionsSatisfied;
    assert.equal(summary.outcome === 'DISPOSITION_NEEDED', !gateCited);
    assert.equal(summary.f3Outcome === 'DISPOSITION_NEEDED', !gateCited);
    assert.equal(summary.outcome === 'SATISFIED', verdict.converged);
    assert.equal(summary.f3Outcome === 'SATISFIED', verdict.converged);
  });
}

test('cited-item (#4070): a same-head cited item with no reply reports DISPOSITION_NEEDED on outcome and f3Outcome, not SATISFIED', () => {
  const summary = helperSummary(CITED_PREVIOUSLY_MISSED_BODY, []);
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
  assert.equal(summary.f3Outcome, 'DISPOSITION_NEEDED');
});

test('cited-item (#4070): a same-head cited item with a qualifying reply still reports SATISFIED on both fields', () => {
  const summary = helperSummary(CITED_PREVIOUSLY_MISSED_BODY, [
    citedDispositionComment({}),
  ]);
  assert.equal(summary.outcome, 'SATISFIED');
  assert.equal(summary.f3Outcome, 'SATISFIED');
});

test('cited-item (#4070): an off-head review with an uncovered cited item never reports DISPOSITION_NEEDED', () => {
  const summary = helperSummary(CITED_PREVIOUSLY_MISSED_BODY, [], OTHER_SHA);
  assert.notEqual(summary.outcome, 'DISPOSITION_NEEDED');
  assert.notEqual(summary.f3Outcome, 'DISPOSITION_NEEDED');
});

test('cited-item (#4070): the evaluators route a same-head uncovered item to DISPOSITION_NEEDED and leave the flag-less default alone', () => {
  const sameHead = {
    lastCopilotCommit: HEAD,
    prHeadSha: HEAD,
    copilotPending: false,
    sameHeadMarkerPresent: false,
    requestMarkerCount: 0,
    elapsedMinutes: 0,
  };
  assert.equal(
    evaluateAdvisoryWaitOutcome({
      ...sameHead,
      citedDispositionsSatisfied: false,
    }),
    'DISPOSITION_NEEDED',
  );
  assert.equal(
    evaluateAdvisoryWaitF3Outcome({
      ...sameHead,
      citedDispositionsSatisfied: false,
    }),
    'DISPOSITION_NEEDED',
  );
  assert.equal(evaluateAdvisoryWaitOutcome(sameHead), 'SATISFIED');
  assert.equal(evaluateAdvisoryWaitF3Outcome(sameHead), 'SATISFIED');
  const offHead = {
    ...sameHead,
    lastCopilotCommit: OTHER_SHA,
    citedDispositionsSatisfied: false,
  };
  assert.notEqual(evaluateAdvisoryWaitOutcome(offHead), 'DISPOSITION_NEEDED');
  assert.notEqual(evaluateAdvisoryWaitF3Outcome(offHead), 'DISPOSITION_NEEDED');
});

// --- 9h. Same-head union, fail closed (#4070, option B) ----------------------
//
// Every same-head review counts, not only the one a single selector picks. An
// uncovered cited item in any of them blocks SATISFIED, and so does a same-head
// review body the helper cannot read next to a recognized one.

const LATER_SAME_HEAD_REVIEW = '2026-07-11T11:00:00Z';

function helperSummaryFor(
  reviews: ReturnType<typeof restCopilotReview>[],
  comments: ReturnType<typeof citedDispositionComment>[] = [],
) {
  return buildAdvisoryWaitSummary(
    {
      prHeadSha: HEAD,
      reviews,
      requestedReviewers: [],
      timelineEvents: [],
      comments,
    },
    { now: NOW, trustedMarkerLogins: [TRUSTED] },
  );
}

test('union (#4070): a later reply-only same-head review does not clear an earlier uncovered cited item (Codex P1 on #4082)', () => {
  const summary = helperSummaryFor([
    restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
    { ...restCopilotReview('', HEAD), submitted_at: LATER_SAME_HEAD_REVIEW },
  ]);
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
  assert.equal(summary.f3Outcome, 'DISPOSITION_NEEDED');
  // The gate excludes the reply-only review and still fails the cited item.
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          itemCount: 0,
          body: CITED_PREVIOUSLY_MISSED_BODY,
          commitId: HEAD,
        }),
        copilotReview({
          itemCount: 0,
          body: '',
          commitId: HEAD,
          submittedAt: LATER_SAME_HEAD_REVIEW,
          replyOnly: true,
        }),
      ],
      comments: [],
    }),
    baseOptions(),
  );
  assert.equal(
    verdict.review.suppressedCitation.citedDispositionsSatisfied,
    false,
  );
});

test('union (#4070): a later clean same-head review does not clear an earlier uncovered cited item', () => {
  const summary = helperSummaryFor([
    restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
    {
      ...restCopilotReview(MINIMAL_V2_REVIEW_BODY, HEAD),
      submitted_at: LATER_SAME_HEAD_REVIEW,
    },
  ]);
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
});

test('union (#4070): an earlier cited item answered by a stamped reply, then a later clean same-head review, still reports SATISFIED', () => {
  const summary = helperSummaryFor(
    [
      restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
      {
        ...restCopilotReview(MINIMAL_V2_REVIEW_BODY, HEAD),
        submitted_at: LATER_SAME_HEAD_REVIEW,
      },
    ],
    [citedDispositionComment({})],
  );
  assert.equal(summary.outcome, 'SATISFIED');
  assert.equal(summary.f3Outcome, 'SATISFIED');
});

test('union (#4070): a same-head review whose body the helper cannot read disagrees with a recognized one, so it is not SATISFIED', () => {
  const summary = helperSummaryFor([
    restCopilotReview(MINIMAL_V2_REVIEW_BODY, HEAD),
    {
      ...restCopilotReview('Copilot could not review this pull request.', HEAD),
      submitted_at: LATER_SAME_HEAD_REVIEW,
    },
  ]);
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
  assert.equal(summary.f3Outcome, 'DISPOSITION_NEEDED');
});

test('union (#4070, fail closed): an empty-body same-head review blocks as unreadable, and a trusted review-ack for the head clears it', () => {
  const blocked = helperSummaryFor([
    restCopilotReview(MINIMAL_V2_REVIEW_BODY, HEAD),
    {
      ...restCopilotReview('', HEAD),
      submitted_at: LATER_SAME_HEAD_REVIEW,
    },
  ]);
  assert.equal(blocked.outcome, 'DISPOSITION_NEEDED');
  const cleared = helperSummaryFor(
    [
      restCopilotReview(MINIMAL_V2_REVIEW_BODY, HEAD),
      {
        ...restCopilotReview('', HEAD),
        submitted_at: LATER_SAME_HEAD_REVIEW,
      },
    ],
    [
      {
        author: { login: TRUSTED },
        body: `review-ack: ${AGENT_ID} ${HEAD} 2026-07-11T11:30:00Z`,
        createdAt: '2026-07-11T11:30:00Z',
        lastEditedAt: null,
      },
    ],
  );
  assert.equal(cleared.outcome, 'SATISFIED');
});

test('union (#4070): a reply posted before a later cited review cannot answer it, so two replies after the first review do not settle both (Codex P1 on #4082)', () => {
  const summary = helperSummaryFor(
    [
      restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
      {
        ...restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
        submitted_at: '2026-07-11T11:00:00Z',
      },
    ],
    [
      citedDispositionComment({ createdAt: '2026-07-11T10:30:00Z' }),
      citedDispositionComment({ createdAt: '2026-07-11T10:40:00Z' }),
    ],
  );
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
});

test('union (#4070): one reply for the first review and one posted after the later review settle both', () => {
  const summary = helperSummaryFor(
    [
      restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
      {
        ...restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
        submitted_at: '2026-07-11T11:00:00Z',
      },
    ],
    [
      citedDispositionComment({ createdAt: '2026-07-11T10:30:00Z' }),
      citedDispositionComment({ createdAt: '2026-07-11T11:30:00Z' }),
    ],
  );
  assert.equal(summary.outcome, 'SATISFIED');
});

// --- 9i. Same-head union: one reply answers one item (#4070, round 3) -------

test('union (#4070): two same-head reviews with one cited item each, answered by one reply posted after both, do not settle (Codex P1 on #4082)', () => {
  const summary = helperSummaryFor(
    [
      restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
      {
        ...restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
        submitted_at: LATER_SAME_HEAD_REVIEW,
      },
    ],
    [citedDispositionComment({ createdAt: '2026-07-11T11:30:00Z' })],
  );
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
  assert.equal(summary.f3Outcome, 'DISPOSITION_NEEDED');
});

test('union (#4070): two cited items across two same-head reviews, answered by two replies posted after the later review, settle', () => {
  const summary = helperSummaryFor(
    [
      restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
      {
        ...restCopilotReview(CITED_PREVIOUSLY_MISSED_BODY, HEAD),
        submitted_at: LATER_SAME_HEAD_REVIEW,
      },
    ],
    [
      citedDispositionComment({ createdAt: '2026-07-11T11:30:00Z' }),
      citedDispositionComment({ createdAt: '2026-07-11T11:31:00Z' }),
    ],
  );
  assert.equal(summary.outcome, 'SATISFIED');
});

test('union (#4070): an unreadable same-head review that a trusted review-ack for the head follows is settled, as the gate clears it', () => {
  const summary = helperSummaryFor(
    [
      restCopilotReview(MINIMAL_V2_REVIEW_BODY, HEAD),
      {
        ...restCopilotReview(
          'Copilot could not review this pull request.',
          HEAD,
        ),
        submitted_at: LATER_SAME_HEAD_REVIEW,
      },
    ],
    [
      {
        author: { login: TRUSTED },
        body: `review-ack: ${AGENT_ID} ${HEAD} 2026-07-11T11:30:00Z`,
        createdAt: '2026-07-11T11:30:00Z',
        lastEditedAt: null,
      },
    ],
  );
  assert.equal(summary.outcome, 'SATISFIED');
});

// --- 9j. An unreadable same-head review alone routes to the disposition step
// (#4070, rp1kz): no recognized review is left to select, so before this change
// the evaluator fell through to REQUEST_NEEDED.

test('unreadable only (#4070, rp1kz): one same-head review with an unreadable body reports DISPOSITION_NEEDED, not REQUEST_NEEDED', () => {
  const summary = helperSummaryFor([
    restCopilotReview('Copilot could not review this pull request.', HEAD),
  ]);
  assert.equal(summary.outcome, 'DISPOSITION_NEEDED');
  assert.equal(summary.f3Outcome, 'DISPOSITION_NEEDED');
});

test('unreadable only (#4070, rp1kz): a trusted review-ack for the head after it clears the route', () => {
  const summary = helperSummaryFor(
    [restCopilotReview('Copilot could not review this pull request.', HEAD)],
    [
      {
        author: { login: TRUSTED },
        body: `review-ack: ${AGENT_ID} ${HEAD} 2026-07-11T11:30:00Z`,
        createdAt: '2026-07-11T11:30:00Z',
        lastEditedAt: null,
      },
    ],
  );
  assert.notEqual(summary.outcome, 'DISPOSITION_NEEDED');
});

// --- Copilot "wasn't able to review any files" decline (#4142) -----------
// The decline is a terminal decline for this head, not a review. Clause 1
// stays fail-closed until a trusted review-ack covers it, and the terminal
// state is reachable at once, with no window wait.

const NO_REVIEWABLE_FILES_BODY_4142 =
  "Copilot wasn't able to review any files in this pull request. Check if the **Files changed** in this pull request are included in [default exclusions](https://docs.github.com/en/copilot/reference/review-excluded-files).\n\n\n\n";

test('decline (#4142): an on-HEAD no-reviewable-files notice is a terminal decline, not a review, and reaches COPILOT_UNAVAILABLE at once', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body: NO_REVIEWABLE_FILES_BODY_4142 }),
      ],
      claimEvents: [claimComment()],
    }),
    baseOptions({
      headCommittedAt: RECENT,
      headObservedAt: RECENT,
      waiverMode: 'maintainer-authorized',
      waivableSelectors: ADVISORY_CONVERGENCE_WAIVABLE,
    }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'decline-no-reviewable-files');
  assert.equal(verdict.review.satisfied, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.match(verdict.reasons.join('\n'), /decline-no-reviewable-files/);
  assert.doesNotMatch(verdict.reasons.join('\n'), /bodyShape: unrecognized/);
  assert.equal(verdict.terminal.state, 'COPILOT_UNAVAILABLE');
  assert.equal(verdict.terminal.reason, 'copilot-declined-no-reviewable-files');
  assert.equal(verdict.terminal.clockAnchor, '');
  assert.equal(verdict.terminal.completedCycleCount, 0);
  assert.match(
    formatAssertNextActions(verdict),
    /wasn't able to review any files/,
  );
});

test('decline (#4142): a trusted review-ack after the body has been read clears Clause 1, and nothing else changes', () => {
  const ackAfterReview = '2026-07-11T10:30:00Z';
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({ itemCount: 0, body: NO_REVIEWABLE_FILES_BODY_4142 }),
      ],
      claimEvents: [claimComment()],
      comments: [reviewAckComment(ackAfterReview)],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
});

test('decline (#4142): a decline on an earlier head does not affect a genuine later review on the current head', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [
        copilotReview({
          commitId: OTHER_SHA,
          itemCount: 0,
          body: NO_REVIEWABLE_FILES_BODY_4142,
          submittedAt: '2026-07-11T09:00:00Z',
        }),
        copilotReview({ itemCount: 0 }),
      ],
      claimEvents: [claimComment()],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.review.bodyShape, 'overview-v2');
  assert.equal(verdict.review.satisfied, true);
  assert.notEqual(
    verdict.terminal.reason,
    'copilot-declined-no-reviewable-files',
  );
});

// --- #5507: the low-risk no-review waiver --------------------------------
// The collector reads the tier (tests/advisory-convergence-fake-provider.test.mts
// covers that read); these cases drive the pure verdict with a tier already
// read, so the waiver rules are pinned without any provider.

function lowRiskTier(
  overrides: Partial<
    NonNullable<AdvisoryConvergenceInputs['lowRiskTier']>
  > = {},
): NonNullable<AdvisoryConvergenceInputs['lowRiskTier']> {
  return {
    tier: 'low-risk',
    reason: 'every changed file is under docs/ or tests/',
    safetyPathHits: [],
    copilotPending: false,
    ...overrides,
  };
}

test('#5507 low-risk waiver: a docs-only head with no Copilot review converges and needs no review request', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], lowRiskTier: lowRiskTier() }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.review.found, false);
  assert.equal(verdict.review.satisfied, true);
  assert.equal(verdict.converged, true);
  assert.equal(verdict.ready, true);
  assert.deepEqual(verdict.reasons, []);
  assert.deepEqual(verdict.nextActions, []);
  assert.deepEqual(verdict.lowRiskTier, lowRiskTier());
});

test('#5507 low-risk waiver: a review-required tier or a pending copilot state keeps the no-review verdict', () => {
  const cases = [
    lowRiskTier({
      tier: 'review-required',
      reason: 'src/scripts/x.mts is a safety path',
      safetyPathHits: ['src/scripts/x.mts'],
    }),
    lowRiskTier({ copilotPending: true }),
  ];
  for (const tier of cases) {
    const verdict = computeAdvisoryConvergenceVerdict(
      baseInputs({ reviews: [], lowRiskTier: tier }),
      baseOptions(),
    );
    assertValidVerdict(verdict);
    assert.equal(verdict.pending, true);
    assert.equal(verdict.converged, false);
    assert.equal(verdict.ready, false);
    assert.deepEqual(verdict.reasons, [
      'copilot has not reviewed this pull request yet',
    ]);
    assert.ok(
      verdict.nextActions.some(
        (action) =>
          action.token ===
          ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.REQUEST_REVIEW,
      ),
    );
  }
});

test('#5507 low-risk waiver: a non-default primary bot never waives', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], lowRiskTier: lowRiskTier() }),
    baseOptions({ primaryBotLogin: 'octocat' }),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, true);
  assert.equal(verdict.ready, false);
  assert.deepEqual(verdict.reasons, [
    'octocat has not reviewed this pull request yet',
  ]);
});

test('#5507 low-risk waiver: an older Copilot review keeps the verdict it had without the tier', () => {
  const reviews = [copilotReview({ commitId: OTHER_SHA })];
  const without = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews }),
    baseOptions(),
  );
  const withTier = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews, lowRiskTier: lowRiskTier() }),
    baseOptions(),
  );
  assertValidVerdict(withTier);
  assert.equal(withTier.review.found, true);
  assert.equal(withTier.pending, true);
  assert.equal(withTier.converged, without.converged);
  assert.equal(withTier.ready, without.ready);
  assert.deepEqual(withTier.reasons, without.reasons);
  assert.deepEqual(withTier.nextActions, without.nextActions);
});

test('#5507 low-risk waiver: the sameHeadReroll evidence is unchanged by the waiver', () => {
  const without = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [] }),
    baseOptions(),
  );
  const withTier = computeAdvisoryConvergenceVerdict(
    baseInputs({ reviews: [], lowRiskTier: lowRiskTier() }),
    baseOptions(),
  );
  assert.deepEqual(withTier.sameHeadReroll, without.sameHeadReroll);
});

test('#5507 low-risk waiver: a waived pull request with an unresolved Copilot thread stays not ready and drops only the review request', () => {
  const verdict = computeAdvisoryConvergenceVerdict(
    baseInputs({
      reviews: [],
      lowRiskTier: lowRiskTier(),
      threads: [
        {
          id: 'PRT_1',
          isResolved: false,
          comments: {
            nodes: [
              {
                author: { login: COPILOT_LOGIN },
                body: 'nit: consider extracting this into a helper',
                createdAt: OLD,
                updatedAt: OLD,
              },
            ],
          },
        },
      ],
    }),
    baseOptions(),
  );
  assertValidVerdict(verdict);
  assert.equal(verdict.pending, false);
  assert.equal(verdict.converged, false);
  assert.equal(verdict.ready, false);
  assert.equal(
    verdict.nextActions.some(
      (action) =>
        action.token === ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.REQUEST_REVIEW,
    ),
    false,
  );
  assert.ok(verdict.reasons.some((reason) => reason.includes('PRT_1')));
});
