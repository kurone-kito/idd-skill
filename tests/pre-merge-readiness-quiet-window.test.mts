import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPreMergeReadinessSummary,
  computePreMergeReadinessBlockers,
  findTrustedReviewWaitSkipHeadSha,
  renderReviewAckMarker,
  renderReviewWaitSkipMarker,
} from '../src/scripts/protocol-helpers.mts';

const HEAD = '1'.repeat(40);
const OTHER_HEAD = '2'.repeat(40);
const NOW = '2026-12-21T00:00:00Z';

const ADVISORY_BOT_GATES = [
  'advisory-wait',
  'secondary-quiet-window',
  'copilot-terminal-unavailable',
  'stale-request-recovery',
];

// A minimal report whose inputs raise all four advisory-bot gates today.
function advisoryReport(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    prHeadSha: HEAD,
    secondaryQuietWindow: {
      elapsed: false,
      minutes: 15,
      anchorAt: '2026-12-21T00:00:00Z',
      remainingMinutes: 5,
    },
    advisoryWait: {
      f3Outcome: 'WAIT',
      copilotUnavailable: true,
      copilotUnavailableWaived: false,
      lastCopilotCommit: '',
    },
    claim: { expectedClaimId: 'clm-1', expectedAgentId: '' },
    ...extra,
  };
}

function gates(report: Record<string, unknown>): string[] {
  return computePreMergeReadinessBlockers(report).map(
    (blocker) => blocker.gate,
  );
}

test('review-quiet-window: WAIT blocks, and the three passing outcomes do not', () => {
  assert.ok(
    gates({ prHeadSha: HEAD, reviewWait: { outcome: 'WAIT' } }).includes(
      'review-quiet-window',
    ),
  );
  for (const outcome of ['EARLY_EXIT', 'QUIET_ELAPSED', 'SKIPPED']) {
    assert.ok(
      !gates({ prHeadSha: HEAD, reviewWait: { outcome } }).includes(
        'review-quiet-window',
      ),
      outcome,
    );
  }
});

test('review-quiet-window: a missing or unknown outcome fails closed', () => {
  // Only the exact upper-case strings pass: a lower-case copy, a non-string
  // that stringifies to a passing value, and a null section all block.
  for (const reviewWait of [
    {},
    { outcome: 'DONE' },
    { outcome: 'wait' },
    { outcome: 'quiet_elapsed' },
    { outcome: ['QUIET_ELAPSED'] },
    { outcome: null },
    null,
  ]) {
    assert.ok(
      gates({ prHeadSha: HEAD, reviewWait }).includes('review-quiet-window'),
      JSON.stringify(reviewWait),
    );
  }
});

test('review-quiet-window: the detail names the outcome and the wait state', () => {
  const blocker = computePreMergeReadinessBlockers({
    prHeadSha: HEAD,
    reviewWait: {
      outcome: 'WAIT',
      quietUntil: '2026-12-21T00:30:00Z',
      missingReviewers: ['claude'],
      pendingRequestCount: 1,
      unresolvedThreadCount: 2,
    },
  }).find((entry) => entry.gate === 'review-quiet-window');
  assert.equal(
    blocker?.detail,
    'outcome=WAIT quietUntil=2026-12-21T00:30:00Z missingReviewers=["claude"] pendingRequestCount=1 unresolvedThreadCount=2',
  );
});

test('review-quiet-window: the detail reads "unknown" for absent fields', () => {
  const blocker = computePreMergeReadinessBlockers({
    prHeadSha: HEAD,
    reviewWait: {},
  }).find((entry) => entry.gate === 'review-quiet-window');
  assert.equal(
    blocker?.detail,
    'outcome=missing quietUntil=unknown missingReviewers=[] pendingRequestCount=unknown unresolvedThreadCount=unknown',
  );
});

test('review-quiet-window: a present reviewWait replaces the four advisory-bot gates', () => {
  // Without reviewWait every one of the four gates is raised.
  const without = gates(advisoryReport());
  for (const gate of ADVISORY_BOT_GATES) {
    assert.ok(without.includes(gate), `without reviewWait: ${gate}`);
  }
  // With reviewWait none of them is, whatever the outcome says.
  for (const outcome of ['WAIT', 'EARLY_EXIT', 'QUIET_ELAPSED', 'SKIPPED']) {
    const withWait = gates(advisoryReport({ reviewWait: { outcome } }));
    for (const gate of ADVISORY_BOT_GATES) {
      assert.ok(!withWait.includes(gate), `${outcome}: ${gate}`);
    }
  }
});

test('review-quiet-window: a present reviewWait leaves every other gate in force', () => {
  const withWait = gates(
    advisoryReport({
      reviewWait: { outcome: 'QUIET_ELAPSED' },
      prHeadSha: 'not-a-sha',
    }),
  );
  assert.ok(withWait.includes('head-sha'));
  assert.ok(withWait.includes('review-currency'));
  assert.ok(withWait.includes('unresolved-threads'));
  assert.ok(withWait.includes('ci'));
});

test('review-quiet-window: an absent reviewWait behaves as before', () => {
  assert.ok(!gates({ prHeadSha: HEAD }).includes('review-quiet-window'));
  // An explicit undefined is the same as absent: the key is never switched on.
  assert.ok(
    !gates({ prHeadSha: HEAD, reviewWait: undefined }).includes(
      'review-quiet-window',
    ),
  );
  assert.ok(gates({ prHeadSha: HEAD, reviewWait: undefined }).includes('ci'));
});

test('buildPreMergeReadinessSummary: a WAIT reviewWait option blocks and is reported', () => {
  const summary = buildPreMergeReadinessSummary(
    { prHeadSha: HEAD },
    { now: NOW, reviewWait: { outcome: 'WAIT' } },
  );
  assert.equal(summary.ready, false);
  assert.deepEqual(summary.reviewWait, { outcome: 'WAIT' });
  assert.ok(
    (summary.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'review-quiet-window',
    ),
  );
  assert.ok(
    !(summary.blockers as { gate: string }[]).some((blocker) =>
      ADVISORY_BOT_GATES.includes(blocker.gate),
    ),
  );
});

test('buildPreMergeReadinessSummary: the section replaces a gate the builder really raises', () => {
  // Control: this input raises copilot-terminal-unavailable on its own.
  const blockerGates = (extra: Record<string, unknown>) =>
    (
      buildPreMergeReadinessSummary(
        { prHeadSha: HEAD },
        { now: NOW, copilotUnavailable: true, ...extra },
      ).blockers as { gate: string }[]
    ).map((blocker) => blocker.gate);
  assert.ok(blockerGates({}).includes('copilot-terminal-unavailable'));
  const withWait = blockerGates({ reviewWait: { outcome: 'QUIET_ELAPSED' } });
  assert.ok(!withWait.includes('copilot-terminal-unavailable'));
  assert.ok(!withWait.includes('review-quiet-window'));
});

test('buildPreMergeReadinessSummary: without the option the report has no reviewWait key', () => {
  const summary = buildPreMergeReadinessSummary(
    { prHeadSha: HEAD },
    { now: NOW },
  );
  assert.equal('reviewWait' in summary, false);
  assert.ok(
    !(summary.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'review-quiet-window',
    ),
  );
});

const isTrustedAuthor = (login: string) => login === 'trusted';

function skipComment(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    body: renderReviewWaitSkipMarker({
      agentId: 'a',
      headSha: HEAD,
      timestamp: NOW,
    }),
    author: { login: 'trusted' },
    lastEditedAt: null,
    ...overrides,
  };
}

test('findTrustedReviewWaitSkipHeadSha: returns the head for a trusted, unedited marker naming it', () => {
  assert.equal(
    findTrustedReviewWaitSkipHeadSha([skipComment()], {
      headSha: HEAD,
      isTrustedAuthor,
    }),
    HEAD,
  );
});

test('findTrustedReviewWaitSkipHeadSha: finds the marker among other comments', () => {
  assert.equal(
    findTrustedReviewWaitSkipHeadSha(
      [
        {
          body: 'looks good',
          author: { login: 'trusted' },
          lastEditedAt: null,
        },
        skipComment({ author: { login: 'stranger' } }),
        skipComment(),
      ],
      { headSha: HEAD, isTrustedAuthor },
    ),
    HEAD,
  );
});

test('findTrustedReviewWaitSkipHeadSha: scans past trusted comments that do not match', () => {
  // A trusted marker for an older head, then a trusted but edited marker for
  // this head, then the matching one: the finder must reach the last comment.
  const older = skipComment({
    body: renderReviewWaitSkipMarker({
      agentId: 'a',
      headSha: OTHER_HEAD,
      timestamp: NOW,
    }),
  });
  assert.equal(
    findTrustedReviewWaitSkipHeadSha(
      [older, skipComment({ lastEditedAt: NOW }), skipComment()],
      { headSha: HEAD, isTrustedAuthor },
    ),
    HEAD,
  );
});

test('findTrustedReviewWaitSkipHeadSha: returns null for every untrusted shape', () => {
  const find = (comments: Record<string, unknown>[]) =>
    findTrustedReviewWaitSkipHeadSha(comments, {
      headSha: HEAD,
      isTrustedAuthor,
    });
  // No comments at all.
  assert.equal(find([]), null);
  // The marker names another head.
  assert.equal(
    find([
      skipComment({
        body: renderReviewWaitSkipMarker({
          agentId: 'a',
          headSha: OTHER_HEAD,
          timestamp: NOW,
        }),
      }),
    ]),
    null,
  );
  // The author is not trusted.
  assert.equal(find([skipComment({ author: { login: 'stranger' } })]), null);
  // The comment was edited after posting.
  assert.equal(
    find([skipComment({ lastEditedAt: '2026-12-21T00:05:00Z' })]),
    null,
  );
  // The edit state was never resolved.
  const unresolved = skipComment();
  delete unresolved.lastEditedAt;
  assert.equal(find([unresolved]), null);
  // The body is a review-ack marker for the same head.
  assert.equal(
    find([
      skipComment({
        body: renderReviewAckMarker({
          agentId: 'a',
          headSha: HEAD,
          timestamp: NOW,
        }),
      }),
    ]),
    null,
  );
  // The body is not a marker, or is missing.
  assert.equal(find([skipComment({ body: 'review-wait-skip: nope' })]), null);
  assert.equal(find([skipComment({ body: null })]), null);
});

test('findTrustedReviewWaitSkipHeadSha: compares the head exactly', () => {
  // The head carries hex letters, so an upper-case copy is a different string.
  const lettered = 'abcdef0123'.repeat(4);
  const comments = [
    skipComment({
      body: renderReviewWaitSkipMarker({
        agentId: 'a',
        headSha: lettered,
        timestamp: NOW,
      }),
    }),
  ];
  assert.equal(
    findTrustedReviewWaitSkipHeadSha(comments, {
      headSha: lettered,
      isTrustedAuthor,
    }),
    lettered,
  );
  assert.equal(
    findTrustedReviewWaitSkipHeadSha(comments, {
      headSha: lettered.toUpperCase(),
      isTrustedAuthor,
    }),
    null,
  );
  assert.equal(
    findTrustedReviewWaitSkipHeadSha(comments, {
      headSha: lettered.slice(0, 12),
      isTrustedAuthor,
    }),
    null,
  );
});
