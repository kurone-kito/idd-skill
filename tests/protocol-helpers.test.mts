import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  detectMalformedOperationalMarker,
  operationalMarkerPrefix,
  parseClaimComment,
  parseForcedHandoffComment,
  parseReviewWatermarkComment,
  renderForcedHandoffComment,
} from '../src/scripts/marker-helpers.mts';
import {
  applyClaimEvent,
  buildActivitySnapshotSummary,
  buildForcedHandoffEnableGate,
  buildForcedHandoffRefusalExplainer,
  classifyCommentEditState,
  classifyThreadAckOnlyPostDisposition,
  compareClaimEventOrder,
  compareClaimIds,
  computePreMergeReadinessBlockers,
  DEFAULT_STALE_AGE_MS,
  detectMalformedReviewWatermarkComments,
  EDITED_AFTER_DISPOSITION_HINT,
  explainFreshDisposition,
  hasFreshDisposition,
  hasPendingDecisionMarker,
  hasPendingDecisionReply,
  hasTrustedReviewAckAfter,
  isDispositionComment,
  isSettledDispositionComment,
  isTrustEvidenceComment,
  LIVE_STATUS_DIGEST_MARKER,
  listBlockingPresentRunNames,
  MALFORMED_DISPOSITION_PREFIX_HINT,
  normalizeLinkedPrReference,
  orderClaimEvents,
  resolveActiveClaim,
  resolveActiveClaimForWriteGate,
  resolveActiveClaimWithForcedHandoffTrace,
  resolveLatestReviewWatermark,
  resolvePlanLimitedRequiredChecks,
  resolvePresentRunConclusion,
  STALE_THREAD_DISPOSITION_HINT,
  summarizeAdvisoryWaitMarkers,
  summarizeClaimValidation,
  summarizeDispositionEvidenceForGate,
  summarizeRegularCommentsForGate,
  summarizeRequiredChecks,
} from '../src/scripts/protocol-helpers.mts';

// #2014: `buildActivitySnapshotSummary` (the `reviewCurrency` producer) and
// `summarizeDispositionEvidenceForGate` (the `dispositionEvidence` producer)
// both classify a post-disposition advisory-bot reply as "ack-only", but used
// to compute that classification with structurally different logic that could
// disagree on the identical PR state. This file exercises both producers
// side-by-side against the same thread fixture and asserts they agree.
//
// Two of the four reported asymmetries are fixed here (see the PR body for
// the other two, left as intentional scope differences):
//   1. Anchor-set asymmetry -- an advisory bot must never anchor "a
//      disposition exists" in either producer (`buildActivitySnapshotSummary`
//      already subtracted `advisoryBotLogins` from its disposition-author
//      set; `summarizeDispositionEvidenceForGate`'s ack-only anchor did not).
//   2. Marker-recognition asymmetry -- the terminal
//      `**Rejection confirmed by maintainer**` disposition
//      (`isRejectionConfirmedDisposition`) must be recognized by both
//      producers' ack-only anchors, not just `summarizeDispositionEvidenceForGate`'s.

test('reviewCurrency and dispositionEvidence agree a shared advisory/IDD-agent login cannot anchor a disposition (#2014)', () => {
  // `dual-bot` is configured as BOTH a trusted IDD-agent/marker login AND an
  // advisory-bot login (a plausible overlap, e.g. a shared automation
  // account) -- its own `**Accepted**` reply must not anchor "a disposition
  // exists" for the ack-only classifier in either producer, so a genuine
  // advisory bot's later courtesy reply still counts as real new activity
  // that keeps the thread blocking.
  const thread = {
    id: 'thread-dual-bot-anchor',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TC-1',
          author: { login: 'reviewer-a' },
          body: 'please double check this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'TC-2',
          author: { login: 'dual-bot' },
          body: '**Accepted** — looks fine.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TC-3',
          author: { login: 'coderabbitai[bot]' },
          body: 'Thanks for confirming.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const dispositionSummary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['dual-bot'],
      advisoryBotLogins: ['dual-bot', 'coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );
  const activitySummary = buildActivitySnapshotSummary(
    { comments: [], reviews: [], threads: [thread], checks: [] },
    {
      trustedMarkerLogins: ['dual-bot'],
      advisoryBotLogins: ['dual-bot', 'coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['dual-bot'],
    },
  );

  // dispositionEvidence: the thread still blocks -- `dual-bot`'s own reply
  // cannot count as a disposition anchor once it is also an advisory bot.
  assert.equal(dispositionSummary.route, 'return-to-e1');
  assert.equal(dispositionSummary.blockingCount, 1);
  assert.equal(
    dispositionSummary.missingThreads[0].reason,
    'missing-fresh-disposition',
  );
  assert.equal(
    dispositionSummary.missingThreads[0].ackOnlyPostDisposition,
    false,
  );
  assert.equal(dispositionSummary.soleCauseAckOnlyPostDisposition, false);

  // reviewCurrency: agrees -- CodeRabbit's reply is genuine new activity,
  // not an ack-only courtesy reply, since there is no valid anchor either.
  assert.deepEqual(activitySummary.ackOnly.items, []);
  assert.equal(
    activitySummary.effective.maxActivityUpdatedAt,
    '2026-05-12T02:00:00Z',
  );
});

test('reviewCurrency and dispositionEvidence agree a rejection-confirmed-by-maintainer reply anchors post-disposition acks (#2014)', () => {
  // The AMD -> maintainer-agrees flow posts `**Rejection confirmed by
  // maintainer**` instead of a fresh `**Rejected**` re-post
  // (idd-review-triage.instructions.md E6). Both producers must recognize it
  // as a real disposition anchor, or the advisory bot's later courtesy reply
  // is misclassified as new blocking activity by whichever producer misses
  // the marker.
  const thread = {
    id: 'thread-rejection-confirmed',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'RC-1',
          author: { login: 'reviewer-a' },
          body: 'please reconsider this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'RC-2',
          author: { login: 'idd-bot' },
          body: '**Rejection confirmed by maintainer** — agreed, no action needed.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'RC-3',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const dispositionSummary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );
  const activitySummary = buildActivitySnapshotSummary(
    { comments: [], reviews: [], threads: [thread], checks: [] },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  // dispositionEvidence already recognized the marker before this fix.
  assert.equal(dispositionSummary.route, 'return-to-e1');
  assert.equal(dispositionSummary.blockingCount, 1);
  assert.equal(
    dispositionSummary.missingThreads[0].reason,
    'missing-fresh-disposition',
  );
  assert.equal(
    dispositionSummary.missingThreads[0].ackOnlyPostDisposition,
    true,
  );
  assert.equal(dispositionSummary.soleCauseAckOnlyPostDisposition, true);

  // reviewCurrency now agrees: CodeRabbit's reply is ack-only, so it is
  // excluded from the effective (blocking) activity timestamp.
  assert.deepEqual(
    activitySummary.ackOnly.items.map((item) => [item.kind, item.id]),
    [['thread-reply', 'RC-3']],
  );
  assert.equal(activitySummary.maxActivityUpdatedAt, '2026-05-12T02:00:00Z');
  assert.equal(
    activitySummary.effective.maxActivityUpdatedAt,
    '2026-05-12T00:30:00Z',
  );
});

// #4306: a reply that carries the pending-decision marker anchors no
// post-disposition window, so a later courtesy ack from an advisory bot stays
// blocking activity in the snapshot and the disposition evidence names the
// thread as a pending decision.
test('a pending-decision reply anchors no ack-only window in the snapshot or the disposition evidence (#4306)', () => {
  const thread = {
    id: 'thread-pending-ack',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PA-1',
          author: { login: 'reviewer-a' },
          body: 'please reconsider this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'PA-2',
          author: { login: 'idd-bot' },
          body: '**Accepted** (part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the rest is open.\n\n<!-- idd-skill-review-reply -->',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'PA-3',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };
  const evidence = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );
  assert.equal(evidence.route, 'return-to-e1');
  assert.equal(evidence.missingThreads[0].reason, 'pending-decision');
  assert.equal(evidence.missingThreads[0].ackOnlyPostDisposition, false);
  assert.equal(evidence.soleCauseAckOnlyPostDisposition, false);

  const activity = buildActivitySnapshotSummary(
    { comments: [], reviews: [], threads: [thread], checks: [] },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );
  assert.deepEqual(activity.ackOnly.items, []);
  assert.equal(activity.effective.maxActivityUpdatedAt, '2026-05-12T02:00:00Z');
});

// #4306: the terminal `**Rejection confirmed by maintainer**` marker is a
// disposition only on a resolved thread, and not when the same body also
// carries the pending-decision marker.
test('a Rejection confirmed reply that carries the pending marker is not a disposition, and a plain one still is (#4306)', () => {
  const resolvedThread = (replyBody: string) =>
    ({
      id: 'T-rejection-confirmed',
      isResolved: true,
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            author: { login: 'reviewer-a' },
            body: 'please reconsider',
            createdAt: '2026-05-12T00:00:00Z',
            lastEditedAt: null,
          },
          {
            author: { login: 'idd-bot' },
            body: replyBody,
            createdAt: '2026-05-12T00:30:00Z',
            lastEditedAt: null,
          },
        ],
      },
    }) as ExplainedThread;
  const options = {
    isDispositionAuthor: (login: string) => login === 'idd-bot',
  };
  const plain = resolvedThread(
    '**Rejection confirmed by maintainer** — agreed, no action needed.',
  );
  assert.equal(hasFreshDisposition(plain, options), true);
  assert.equal(hasPendingDecisionReply(plain, options), false);

  const contradictory = resolvedThread(
    '**Rejection confirmed by maintainer** — agreed.\n\n**Awaiting maintainer decision** — one question remains.',
  );
  assert.equal(hasFreshDisposition(contradictory, options), false);
  assert.equal(hasPendingDecisionReply(contradictory, options), true);
});

test('classifyThreadAckOnlyPostDisposition reads an older settled disposition as no anchor once a newer pending reply exists (#4306)', () => {
  const thread = (withPending: boolean) =>
    ({
      id: 'T-pending-after-settled',
      isResolved: true,
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            author: { login: 'reviewer-a' },
            body: 'please reconsider',
            createdAt: '2026-05-12T00:00:00Z',
            updatedAt: '2026-05-12T00:00:00Z',
          },
          {
            author: { login: 'idd-bot' },
            body: '**Accepted** — fixed in abc1234',
            createdAt: '2026-05-12T00:30:00Z',
            updatedAt: '2026-05-12T00:30:00Z',
            lastEditedAt: null,
          },
          ...(withPending
            ? [
                {
                  author: { login: 'idd-bot' },
                  body: '**Awaiting maintainer decision** — a new question',
                  createdAt: '2026-05-12T01:00:00Z',
                  updatedAt: '2026-05-12T01:00:00Z',
                  lastEditedAt: null,
                },
              ]
            : []),
          {
            author: { login: 'coderabbitai[bot]' },
            body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
            createdAt: '2026-05-12T02:00:00Z',
            updatedAt: '2026-05-12T02:00:00Z',
          },
        ],
      },
    }) as ExplainedThread;
  const options = {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  // Control: with no pending reply the courtesy ack is ack-only.
  assert.equal(
    classifyThreadAckOnlyPostDisposition(thread(false), options)
      .ackOnlyPostDisposition,
    true,
  );
  assert.deepEqual(
    classifyThreadAckOnlyPostDisposition(thread(true), options),
    {
      ackOnlyPostDisposition: false,
      inPlaceEditOnly: false,
    },
  );
});

// #2696: this gate-level function already read `thread.id` correctly before
// this issue's fix -- the actual bug was upstream (the provider mapping and
// both `normalizeThread` call sites dropped `id` before it reached here; see
// those files' own test coverage for the real regression guards). This test
// pins the AC's explicit requirement directly at this layer: report the real
// thread id whenever the caller supplies one, and fall back to a positional
// `thread-${index+1}` label only when it genuinely has none.
test('summarizeDispositionEvidenceForGate reports the real thread id when present, and the positional fallback only when absent', () => {
  const threadWithRealId = {
    id: 'RT_real_123',
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          body: 'please address this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
      ],
    },
  };
  const threadWithNoId = {
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-b' },
          body: 'and this one too',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
      ],
    },
  };

  const dispositionSummary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [threadWithRealId, threadWithNoId] },
    { iddAgentLogins: [], advisoryBotLogins: [] },
  );

  assert.equal(dispositionSummary.blockingCount, 2);
  assert.equal(dispositionSummary.missingThreads[0].id, 'RT_real_123');
  assert.equal(dispositionSummary.missingThreads[1].id, 'thread-2');
});

// #2618: `classifyThreadAckOnlyPostDisposition` extracted out of
// `summarizeDispositionEvidenceForGate` into a standalone export so F4's
// `audit-pr-cleanup.mts` (no review-snapshot watermark) can share it with
// F2/F3's gate (`snapshotBoundaryAt` supplied). These tests exercise the
// function directly rather than through the gate, in the F4 shape: no
// `snapshotBoundaryAt`.

test('classifyThreadAckOnlyPostDisposition recognizes a courtesy ack with no snapshot boundary (#2618)', () => {
  const thread = {
    id: 'thread-f4-ack-only',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'F4-1',
          author: { login: 'reviewer-a' },
          body: 'please fix this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'F4-2',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'F4-3',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects a non-advisory trailing reply (#2618)', () => {
  const thread = {
    id: 'thread-f4-human-reply',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'F4H-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'F4H-2',
          author: { login: 'reviewer-a' },
          body: 'actually, one more thing',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition fails closed on a genuinely missing disposition (#2618)', () => {
  const thread = {
    id: 'thread-f4-no-disposition',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'F4N-1',
          author: { login: 'reviewer-a' },
          body: 'please fix this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'F4N-2',
          author: { login: 'coderabbitai[bot]' },
          body: 'Thanks for confirming!',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition still honors an explicit snapshot boundary (regression guard, #2618)', () => {
  // Same shape `summarizeDispositionEvidenceForGate`'s own #2014 test above
  // exercises through the gate; this confirms the extracted function keeps
  // the F2/F3 boundary behavior when a caller supplies one.
  const thread = {
    id: 'thread-f2-boundary',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'F2B-1',
          author: { login: 'idd-bot' },
          body: '**Rejection confirmed by maintainer** — agreed, no action needed.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'F2B-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  // The bot's reply predates the boundary, so it never re-blocks the gate.
  const beforeBoundary = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
    snapshotBoundaryAt: '2026-05-12T03:00:00Z',
  });
  assert.equal(beforeBoundary.ackOnlyPostDisposition, false);

  const afterBoundary = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
    snapshotBoundaryAt: '2026-05-12T01:00:00Z',
  });
  assert.equal(afterBoundary.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects edited and unknown dispositions (#3249)', () => {
  const makeThread = (lastEditedAt?: string) => ({
    id: `thread-edit-state-${lastEditedAt ?? 'unknown'}`,
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'EDIT-1',
          author: { login: 'reviewer-a' },
          body: 'please fix this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'EDIT-2',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          ...(lastEditedAt === undefined ? {} : { lastEditedAt }),
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'EDIT-3',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  });

  for (const thread of [makeThread('2026-05-12T01:00:00Z'), makeThread()]) {
    assert.deepEqual(
      classifyThreadAckOnlyPostDisposition(thread, {
        iddAgentLogins: ['idd-bot'],
        advisoryBotLogins: ['coderabbitai[bot]'],
      }),
      { ackOnlyPostDisposition: false, inPlaceEditOnly: false },
    );
  }
});

// #2641: `classifyThreadAckOnlyPostDisposition` now additionally requires
// the post-disposition reply to match a known courtesy-acknowledgment
// template (derived from actually-observed CodeRabbit replies in this
// repository's own merged-PR history), not just author + shape.

test('classifyThreadAckOnlyPostDisposition still recognizes a known-template courtesy ack (#2641)', () => {
  const thread = {
    id: 'thread-known-template-ack',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'KT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'KT-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. The fix addresses the finding.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition recognizes "acknowledged" as a courtesy-ack opening verb (kurone-kito/idd-skill#2657, PR #2895, round 17)', () => {
  // Freshly observed on PR #2895 itself: CodeRabbit's reply opened with
  // "`@kurone-kito`, acknowledged. ..." -- the same confirmation/dismissal
  // opener class the "thanks/confirmed/agreed" verbs already cover, just a
  // synonym the original 18-sample derivation did not happen to include.
  const thread = {
    id: 'thread-acknowledged-ack',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'ACK-1',
          author: { login: 'idd-bot' },
          body: '**Rejected** — reaffirming.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'ACK-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, acknowledged. The whole-file allowlist policy is deliberate and applies across helper-runtime profiles. This finding remains withdrawn.\n\n🐇\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects a novel substantive reply that merely avoids disposition phrasing (#2641)', () => {
  // A brand-new finding that happens not to be shaped like
  // `**Accepted**`/`**Rejected**` must not misclassify as ack-only just
  // because the author is a configured advisory bot -- it also fails the
  // known-template match (no `` `@login` `` confirmation lead-in, no
  // CodeRabbit closing signature), so it stays genuine blocking activity.
  const thread = {
    id: 'thread-novel-non-template-reply',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'NT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'NT-2',
          author: { login: 'coderabbitai[bot]' },
          body: 'Actually, this also affects the retry path -- see line 42.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition fails closed for a reply with no known template, even from a configured advisory bot (#2641)', () => {
  // `chatgpt-codex-connector` has no observed courtesy-ack template in this
  // repository's history (#2641's own research): its replies never report
  // CodeRabbit's own thread-resolve closure (e.g. "✅ Review thread
  // resolved." / "I couldn't resolve..."), so even a superficially
  // ack-shaped opening does not match `isKnownAdvisoryAckTemplate` -- fail
  // closed rather than guess at an unobserved shape. No author check is
  // needed here: any configured advisory bot is eligible, but only a reply
  // that actually reports CodeRabbit's own resolution decision can satisfy
  // the closure half.
  const thread = {
    id: 'thread-unrecognized-bot-ack',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'UB-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'UB-2',
          author: { login: 'chatgpt-codex-connector' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]', 'chatgpt-codex-connector'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a confirmation-shaped reply that raises a new unresolved concern and carries no closure signal (Codex P1 round 1, PR #2649)', () => {
  // A reply can open with a confirmation word and still carry
  // CodeRabbit-flavored text (the auto-generated-reply marker) while
  // raising a genuinely new, unresolved concern -- but CodeRabbit does not
  // report resolving the thread on a reply like this, so it carries no
  // closure signal either.
  const thread = {
    id: 'thread-ack-with-new-concern',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'NC-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'NC-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The first case is fixed, but the ' +
            'retry path still dereferences null; please address it.\n\n' +
            '<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a confirmation-shaped reply that raises a new concern but still carries the reply marker (Codex P1 round 2, PR #2649)', () => {
  // A round-2 adversarial example (#2649): an enumerated "disqualifying"
  // keyword blocklist tried between rounds missed this phrasing entirely
  // ("one more issue" contains none of the blocklisted words). The
  // closure-signal design catches it directly instead: CodeRabbit's
  // auto-generated-reply marker alone is not a closure signal, and this
  // reply reports no thread-resolve attempt.
  const thread = {
    id: 'thread-ack-with-new-concern-round-2',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'NC2-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'NC2-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. One more issue: the retry path ' +
            'dereferences null.\n\n' +
            '<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition recognizes a courtesy ack with the marker-first reply ordering (Codex P2, PR #2649)', () => {
  // CodeRabbit's other marker-led reply form places
  // CODERABBIT_AUTO_GENERATED_REPLY_MARKER before the `@login` mention; a
  // courtesy ack using that same ordering must not be missed just because
  // the opening pattern otherwise anchors on the mention.
  const thread = {
    id: 'thread-marker-first-ack',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MF-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MF-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '<!-- This is an auto-generated reply by CodeRabbit -->\n\n' +
            '`@kurone-kito`, confirmed. Looks good.\n\n' +
            '✅ Review thread resolved.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects a reply carrying only the 🐇 emoji with no closure signal (Copilot, PR #2649)', () => {
  // The bare emoji alone is not CodeRabbit's resolution decision -- any
  // configured advisory bot could in principle include it, so it must not
  // by itself satisfy the closure requirement.
  const thread = {
    id: 'thread-emoji-only',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'EO-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'EO-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n🐇 ✅',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a non-CodeRabbit bot reply that happens to match the opening and closure phrases (Copilot round 4, PR #2649)', () => {
  // The closure phrase is CodeRabbit's own resolution decision in
  // practice, but it is still literal text; a differently-configured
  // advisory bot emitting the identical text must not be misclassified as
  // ack-only just because the content happens to match. The author must
  // specifically be CodeRabbit (`isCodeRabbitLogin`), on top of the
  // content-based signals, not instead of them.
  const thread = {
    id: 'thread-non-coderabbit-author',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'NR-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'NR-2',
          author: { login: 'chatgpt-codex-connector' },
          body:
            '`@kurone-kito`, confirmed. Thanks for the fix.\n\n' +
            '✅ Review thread resolved.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]', 'chatgpt-codex-connector'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

// #2858: the "I couldn't resolve..." fallback closure shape (added in
// #2649 alongside "✅ Review thread resolved.") had no positive regression
// test of its own -- only a comment referenced it. Pin it directly.
test('classifyThreadAckOnlyPostDisposition recognizes the "I couldn\'t resolve" fallback closure shape (#2649, regression added #2858)', () => {
  const thread = {
    id: 'thread-resolve-attempt-failed',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'RF-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'RF-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. Thanks for the fix.\n\n' +
            "I couldn't resolve this review thread on the repository platform. " +
            'Please resolve it manually.\n\n' +
            '<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

// #2858: a third ack shape with no closure trailer at all -- observed
// verbatim on kurone-kito/idd-skill#2853's review thread on the
// issue-reference template link (fetched via GraphQL for byte-exact
// fixtures, boilerplate included: the 🐇 sign-off, the "Learnings used"
// details block, the AI-system disclaimer, and the auto-generated-reply
// marker at the END of the body rather than the start). CodeRabbit
// reports no thread-resolve attempt because the thread was already
// resolved independently before it replied.
test('classifyThreadAckOnlyPostDisposition recognizes the "addresses the ... concern" closure shape with a trailing sign-off (kurone-kito/idd-skill#2853, #2858)', () => {
  const thread = {
    id: 'thread-addresses-concern-with-signoff',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'AC-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'AC-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. The repository-qualified reference addresses the template link-resolution concern.\n\n🐇 ✓\n\n---\n\n<details>\n<summary>🧠 Learnings used</summary>\n\n```\nLearnt from: kurone-kito\nRepo: kurone-kito/idd-skill PR: 1738\nFile: idd-template/docs/idd-design-rationale.md:137-139\nTimestamp: 2026-07-31T13:33:10.518Z\nLearning: In idd-template/docs/, markdown files (particularly idd-design-rationale.md) use structure-mode synchronization via audit/sync-manifest.json, which validates heading signatures only while allowing intentional prose differences. When documenting in template files, use fully qualified issue references (kurone-kito/idd-skill#<number>) to ensure links resolve correctly in adopter repositories. Source repository documentation (docs/) can use bare references (#<number>). Structure-mode validation ensures heading structures match across template and source versions while permitting different reference styles and prose content.\n```\n\n</details>\n\n_You are interacting with an AI system._\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-09-10T05:01:11Z',
          updatedAt: '2026-09-10T05:01:11Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition recognizes the "addresses the ... finding" closure shape with no sign-off at all (kurone-kito/idd-skill#2853, #2858)', () => {
  const thread = {
    id: 'thread-addresses-finding-no-signoff',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'AF-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'AF-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Commit `80c936a7` addresses the template issue-reference finding.\n\n---\n\n<details>\n<summary>🧠 Learnings used</summary>\n\n```\nLearnt from: kurone-kito\nRepo: kurone-kito/idd-skill PR: 1738\nFile: idd-template/docs/idd-design-rationale.md:137-139\nTimestamp: 2026-07-31T13:33:10.518Z\nLearning: In idd-template/docs/, markdown files (particularly idd-design-rationale.md) use structure-mode synchronization via audit/sync-manifest.json, which validates heading signatures only while allowing intentional prose differences. When documenting in template files, use fully qualified issue references (kurone-kito/idd-skill#<number>) to ensure links resolve correctly in adopter repositories. Source repository documentation (docs/) can use bare references (#<number>). Structure-mode validation ensures heading structures match across template and source versions while permitting different reference styles and prose content.\n```\n\n</details>\n\n_You are interacting with an AI system._\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-09-10T05:27:25Z',
          updatedAt: '2026-09-10T05:27:25Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects the "addresses the ... concern" shape when "concern" sits more than 3 modifier tokens away, in the SAME sentence, immediately before genuine boilerplate (Copilot review, #2858; token-count bound since Codex round 7)', () => {
  // Locality guard: the third closure shape's internal gap is bounded so
  // a "concern"/"finding" mention too far from "addresses the" does not
  // create a false closure signal. Originally an 80-character bound;
  // Codex's round 7 replaced it with a 3-modifier-token cap (see the doc
  // comment above `CODERABBIT_ACK_ADDRESSES_CLOSURE_RE`), so this fixture
  // now uses 4 plain noun-phrase tokens -- one over the cap -- rather
  // than an unrealistic 45-token filler, to exercise the actual boundary
  // instead of an arbitrary excess. Copilot's original review on this
  // test flagged that its first version put "finding" in a different
  // sentence with no boilerplate anywhere, so it failed for those two
  // reasons regardless of the distance bound, never actually exercising
  // it. This fixture keeps "concern" in the SAME sentence (no `.!?`
  // between them, so the sentence-boundary guard does not fire) and adds
  // genuine boilerplate immediately after it (so the boilerplate-tail
  // guard does not fire either) -- the over-cap token count is the only
  // remaining reason this must still be rejected.
  const thread = {
    id: 'thread-addresses-far-from-concern',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'FA-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'FA-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the very ' +
            'long compound noun concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects an "addresses the ... concern" opening that goes on to raise a new, unrelated concern in the same sentence span (#2858)', () => {
  // AC3 (issue #2858): "A CodeRabbit reply that is *not* a pure
  // acknowledgment (contains substantive new content) still does not
  // match." The closure sentence must end in a period immediately
  // followed by known CodeRabbit reply boilerplate (or end of body) --
  // a genuinely new concern appended after a comma, rather than a
  // period, never reaches that tail check, even though "concern" is
  // well within the 3-modifier-token gap bound the sibling test above
  // exercises (the comma itself also breaks the token chain outright,
  // since round 7 restricted gap tokens to `[\w-]+`). CodeRabbit's
  // round-4 review on PR #2868 found the original fixture used
  // "partially addresses," so the hedge-adverb guard (guard 5) rejected
  // it before ever reaching the tail check this test is meant to
  // exercise -- the assertion held, but not for the stated reason.
  // Dropped "partially" so the tail check (guard 3) is what actually
  // rejects this fixture, matching the test's own claim.
  const thread = {
    id: 'thread-addresses-concern-but-new-issue',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'CN-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'CN-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the ' +
            'concern, but the retry path still dereferences null.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects an "addresses the ... concern" opening followed by a genuinely new sentence, even with a period boundary (#2858)', () => {
  // A stricter adversarial variant than the comma-joined case above: the
  // closure sentence properly ends in a period, but is followed by a new
  // sentence of ordinary prose ("However, ...") rather than CodeRabbit's
  // own reply boilerplate. The tail anchor requires known boilerplate (or
  // end of body) immediately after that period, so this still does not
  // match -- pinning the doc comment's claim that the tail anchor closes
  // this shape too, not only the comma-joined one.
  const thread = {
    id: 'thread-addresses-concern-new-sentence',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'CS-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'CS-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the retry-path ' +
            'concern. However, the null-check issue in the fallback ' +
            'branch is still unresolved.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

// Codex review findings on PR #2868 (fixing issue #2858), both verified
// against source before accepting: a legitimate structural gap, not the
// semantic "new concern" phrasing this file already documents as out of
// scope.

test('classifyThreadAckOnlyPostDisposition rejects a hedged closure sentence with no trailing boilerplate at all (Codex P1, #2858)', () => {
  // Codex's exact adversarial example: a single-sentence reply --
  // "confirmed. This partially addresses the concern." -- with nothing
  // following it. Every sampled real reply (20/20) carries genuine
  // trailing boilerplate, so the tail anchor no longer accepts a bare
  // end-of-body as a substitute; a hedged, non-committal acknowledgment
  // with no footer at all must not pass on structure alone.
  const thread = {
    id: 'thread-hedged-no-boilerplate',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'HN-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'HN-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. This partially addresses the concern.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a genuinely new concern in a second sentence, even though "concern" itself is not in the first sentence (Codex P1, #2858)', () => {
  // Codex's second adversarial example: "This addresses the requested
  // change. However, I still have a concern." -- the first sentence has
  // no "concern"/"finding" word at all, so an un-narrowed gap could still
  // reach the word "concern" in the unrelated SECOND sentence, since
  // nothing stopped it from skipping the period in between. The gap must
  // exclude sentence-terminating punctuation so "concern"/"finding" is
  // required to appear in the SAME sentence as "addresses the".
  const thread = {
    id: 'thread-cross-sentence-unrelated-concern',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'CX-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'CX-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the requested ' +
            'change. However, I still have a concern.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a hedged "partially addresses" closure sentence even with genuine trailing boilerplate (Codex P1 round 2, #2858)', () => {
  // Codex's round-2 finding: the round-1 fixes (sentence-boundary gap,
  // mandatory boilerplate tail) do not by themselves catch a hedge
  // adverb inside the matched sentence -- "confirmed. This partially
  // addresses the concern.\n\n🐇 ✓" has genuine boilerplate immediately
  // following and never crosses a sentence boundary, so it still passed
  // both round-1 guards. The hedge-adverb guard closes this specific,
  // demonstrated case.
  const thread = {
    id: 'thread-hedged-with-boilerplate',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'HB-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'HB-2',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. This partially addresses the concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a same-sentence "addresses the X but reveals another Y" construction (Codex P1 round 3, #2858)', () => {
  // Codex's round-3 finding: a plain lazy gap could still backtrack past
  // an EARLIER "concern"/"finding" occurrence that failed the
  // boilerplate-tail check, to match a LATER one that succeeds --
  // "confirmed. This addresses the original concern but reveals another
  // finding.\n\n🐇 ✓" has a genuinely new finding joined by "but" in the
  // same sentence, yet the gap could stretch past the first "concern"
  // (not followed by a period) to reach "finding." instead. The gap is
  // now pinned to the FIRST "concern"/"finding" occurrence via a
  // per-character negative lookahead, so this must still be rejected.
  const thread = {
    id: 'thread-addresses-but-reveals-another',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'BR-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'BR-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the original ' +
            'concern but reveals another finding.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition still recognizes a strong "Review thread resolved" closure even when unrelated boilerplate elsewhere contains hedge-shaped wording (Copilot round 3, #2858)', () => {
  // Copilot's round-3 finding on the round-2 hedge-adverb fix: the guard
  // originally tested the WHOLE body, so a genuinely strong closure
  // ("Review thread resolved.") could be wrongly rejected if unrelated
  // trailing boilerplate -- such as a Learnings-used block quoting a
  // past PR's discussion -- happened to contain phrasing like "partially
  // addresses the concern." The hedge-adverb guard is now a lookbehind
  // scoped to only the weaker "addresses the ..." alternative, so it
  // never reaches the two strong forms at all.
  const thread = {
    id: 'thread-strong-closure-with-unrelated-hedge-text',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'SH-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'SH-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed.\n\n✅ Review thread resolved.\n\n' +
            '<details><summary>🧠 Learnings used</summary>\n' +
            'Learning: a past reviewer noted that this pattern only ' +
            'partially addresses the concern in an unrelated PR.\n' +
            '</details>',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects an "addresses the ... concern" closure separated from the opening by an intervening unresolved sentence (Codex round 4, #2858)', () => {
  // Codex's round-4 finding on PR #2868: every guard on
  // `CODERABBIT_ACK_ADDRESSES_CLOSURE_RE` narrows what counts as a
  // closure WITHIN a matched span, but neither closure regex was ever
  // anchored to where the opening ends -- `.test(body)` searches the
  // WHOLE body, so a genuinely new, unresolved concern in its OWN
  // sentence between the opening and the closure was invisible. This is
  // Codex's exact adversarial example: an explicit "remains unresolved"
  // sentence sits between "confirmed." and the closure sentence that
  // follows it. Originally caught by a terminator-count bound (two
  // periods instead of one); round 5 replaced that with the positive
  // lead-in whitelist below, which rejects this fixture too -- "However"
  // is not one of the whitelisted lead-in shapes.
  const thread = {
    id: 'thread-addresses-concern-after-unresolved-sentence',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'AU-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'AU-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. However, the null-check remains ' +
            'unresolved. The documentation update addresses the ' +
            'wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects an unresolved clause joined to the closure with a semicolon instead of a second sentence terminator (Codex round 5, #2868)', () => {
  // Codex's round-5 finding on PR #2868: the round-4 terminator-count
  // bound (at most one `.`/`!`/`?` between opening and closure) is a
  // NEGATIVE bound -- defined by what the gap must NOT contain -- and
  // natural language can join an unresolved clause to the closure
  // without a second terminator at all. A semicolon leaves the count at
  // exactly one and would have passed round 4's guard. The positive
  // lead-in whitelist rejects this outright: "The null-check remains
  // unresolved" is not one of the whitelisted lead-in shapes.
  const thread = {
    id: 'thread-addresses-concern-after-semicolon-clause',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'SC-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'SC-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. The null-check remains unresolved; ' +
            'this update addresses the wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects an unresolved clause joined to the closure with an em dash (regression guard, #2858)', () => {
  // Same class as the semicolon case above, demonstrating the lead-in
  // whitelist closes the general "unbounded joining punctuation" gap
  // rather than just the one punctuation mark Codex happened to probe.
  const thread = {
    id: 'thread-addresses-concern-after-em-dash-clause',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'ED-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'ED-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. The null-check remains unresolved ' +
            '— this update addresses the wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects an unresolved clause joined to the closure with a bare coordinating conjunction (regression guard, #2858)', () => {
  // A third joining shape with no punctuation at all between the
  // opening's period and the closure's lead-in -- confirms the
  // whitelist fails closed on arbitrary lead-in text, not just on
  // specific joining punctuation.
  const thread = {
    id: 'thread-addresses-concern-after-and-conjunction',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'AC5-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'AC5-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. Still broken and this addresses the ' +
            'concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects genuinely new feedback appended right after the "---" boilerplate marker (Codex round 6, #2868)', () => {
  // Codex's round-6 finding on PR #2868: the boilerplate-tail alternation
  // validated only the FIRST recognized token ("---", in this example)
  // and accepted whatever followed it unexamined -- a prefix match, the
  // same "validated a fragment, not the whole shape" bug rounds 4-5
  // already closed on the opening side. This is Codex's exact
  // adversarial example.
  const thread = {
    id: 'thread-addresses-concern-then-prose-after-rule',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TT-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the wording ' +
            'concern.\n\n---\n\nHowever, the null-check remains ' +
            'unresolved.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects genuinely new feedback appended right after the 🐇 sign-off with no separating boilerplate (regression guard, #2858)', () => {
  // Same class as the "---" case above, for the sign-off marker
  // specifically: the tail grammar must require the ENTIRE remainder to
  // be one of the known trailing shapes, not just start with one.
  const thread = {
    id: 'thread-addresses-concern-then-prose-after-signoff',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TS-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TS-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the wording concern.' +
            '\n\n🐇 ✓ However, the null-check remains unresolved.',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects genuinely new feedback sandwiched between two "<details>" blocks (regression guard, #2858)', () => {
  // The details-block sub-pattern forbids consuming past the first
  // "</details>" via a per-character negative lookahead, so it stops at
  // the first "</details>" rather than the last -- confirms a second,
  // unrelated details block later in the tail cannot be used to smuggle
  // prose past the match by making the whole tail look like "one
  // details block" when it is actually two with substantive text between
  // them.
  const thread = {
    id: 'thread-addresses-concern-then-prose-between-details',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TD-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TD-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the wording ' +
            'concern.\n\n---\n\n<details>\n<summary>foo</summary>\n' +
            '</details>\n\nHowever, the null-check remains ' +
            'unresolved.\n\n<details>\n<summary>bar</summary>\n' +
            '</details>',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a coordinating conjunction that swaps in a genuinely different, unaddressed concern (Codex round 7, #2868)', () => {
  // Codex's round-7 finding on PR #2868: the internal gap between
  // "addresses the" and "concern"/"finding" had no positive shape at
  // all -- only "not a period, not concern/finding, within 80 chars" --
  // so a coordinating conjunction could silently swap the addressed
  // topic for a genuinely different one, with only ONE "concern"
  // occurrence (so guard 4's no-backtrack protection never engages) that
  // is immediately followed by genuine boilerplate. This is Codex's
  // exact adversarial example.
  const thread = {
    id: 'thread-addresses-but-leaves-different-concern',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'BL-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'BL-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the documentation ' +
            'issue but leaves a security concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a hedge word hidden inside the internal gap rather than immediately before "addresses" (regression guard, #2858)', () => {
  // The hedge lookbehind only inspects the text immediately preceding
  // "addresses" -- without also excluding hedge words from the internal
  // gap's own token set, "addresses the partially resolved concern"
  // would hide the same hedge inside the gap and bypass the lookbehind
  // entirely. Each gap token is checked against the same closed hedge
  // enumeration via a per-token negative lookahead.
  const thread = {
    id: 'thread-addresses-hedge-inside-gap',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'HG-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'HG-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the partially ' +
            'resolved concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a same-sentence "addresses the X concerns but reveals a new finding" construction using plural nouns (CodeRabbit round 4, #2858)', () => {
  // CodeRabbit's round-4 review on PR #2868: guard 4's per-character
  // negative lookahead only recognized the SINGULAR "concern"/"finding",
  // so a PLURAL first occurrence ("concerns") does not satisfy
  // `\b(?:concern|finding)\b` (no word boundary between "concern" and
  // its trailing "s") and the lookahead trivially succeeds there,
  // letting the gap consume straight through the plural occurrence to
  // reach a later singular one instead -- the same backtrack-past-the-
  // first-occurrence class guard 4 already closed for singular nouns,
  // reopened for plurals.
  const thread = {
    id: 'thread-addresses-plural-concerns-but-reveals-finding',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PL-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'PL-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This addresses the original ' +
            'concerns but reveals another finding.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a hedged "partially  addresses" closure with a double space bypassing the hedge lookbehind (CodeRabbit round 4, #2858)', () => {
  // CodeRabbit's round-4 review on PR #2868: the hedge lookbehind ended
  // in a single `\s`, so two spaces between the hedge word and
  // "addresses" fell outside its fixed one-character gap and bypassed
  // the guard entirely. Widened to `\s+`.
  const thread = {
    id: 'thread-hedged-double-space-bypass',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'DS-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'DS-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, confirmed. This partially  addresses the ' +
            'concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a hedge adjective inside the lead-in noun phrase (self-critique, E2 pass, #2858)', () => {
  // E2 critique pass on this PR found the hedge-word exclusion added to
  // the internal "addresses the ... concern" gap never reached the
  // LEAD-IN's own "the" plus 1-2 word slots, since that whitelist was a
  // purely structural check. "The partial workaround addresses the
  // wording concern" matched despite "partial" being exactly the
  // hedged, non-committal shape the hedge guard exists to reject
  // elsewhere. The first attempted fix reused only the existing
  // degree-ADVERB enumeration and still let this through, since a
  // lead-in noun phrase's modifier is grammatically an ADJECTIVE
  // ("partial", "temporary") rather than an adverb ("partially") --
  // caught empirically before this ever reached review.
  const thread = {
    id: 'thread-leadin-hedge-adjective',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'LH-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'LH-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. The partial workaround addresses ' +
            'the wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a second hedge adjective inside the lead-in noun phrase (self-critique, E2 pass, #2858)', () => {
  // Same class as above with a second word from the adjective
  // enumeration, confirming the fix is not overfit to "partial" alone.
  const thread = {
    id: 'thread-leadin-hedge-adjective-temporary',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'LT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'LT-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. The temporary fix addresses the ' +
            'wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition safely rejects a first "addresses the ... concern" occurrence composed with a genuine second one (self-critique, E2 pass, #2858)', () => {
  // `CODERABBIT_ACK_ADDRESSES_CLOSURE_RE` is not left-anchored, so a
  // first "addresses the ... concern" occurrence that fails only the
  // boilerplate-tail check does not abort the whole match -- the engine
  // retries at a later "addresses" occurrence. This fixture confirms
  // the composition stays safe: the gap from the opening to the SECOND
  // occurrence spans an entire extra sentence ("The retry still
  // fails."), which the lead-in whitelist (guard 6) rejects. This pins
  // an interaction between two independently-motivated guards (the tail
  // anchor and the lead-in whitelist) that was previously untested in
  // combination.
  const thread = {
    id: 'thread-two-addresses-occurrences',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TO-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TO-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the layout concern. ' +
            'The retry still fails. Commit `abc1234` addresses the ' +
            'wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test("classifyThreadAckOnlyPostDisposition recognizes the tail grammar's disclaimer-only branch with no sign-off or details block (self-critique, E2 pass, #2858)", () => {
  // `CODERABBIT_ACK_CLOSURE_TAIL_SOURCE` is a 4-branch alternation; only
  // the full-stack and details-first branches had a positive test before
  // this. This pins the disclaimer-only entry point.
  const thread = {
    id: 'thread-tail-disclaimer-only',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TDO-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TDO-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the wording ' +
            'concern.\n\n_You are interacting with an AI system._',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test("classifyThreadAckOnlyPostDisposition recognizes the tail grammar's marker-only branch with no other boilerplate (self-critique, E2 pass, #2858)", () => {
  // Pins the fourth and final tail-grammar entry point: the bare
  // auto-generated-reply marker with nothing else following the closure.
  const thread = {
    id: 'thread-tail-marker-only',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TMO-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TMO-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the wording ' +
            'concern.\n\n<!-- This is an auto-generated reply by ' +
            'CodeRabbit -->',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition recognizes the lead-in whitelist\'s bare "that"/"it" pronoun branches (self-critique, E2 pass, #2858)', () => {
  // Every existing fixture using "This" as the lead-in pronoun is a
  // NEGATIVE test failing for an unrelated reason; "that" and "it"
  // appeared in no fixture at all. Pins both positively in one test.
  const thatThread = {
    id: 'thread-leadin-that-pronoun',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'PT-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. That addresses the wording ' +
            'concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };
  const itThread = {
    id: 'thread-leadin-it-pronoun',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'PI-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'PI-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. It addresses the wording ' +
            'concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const opts = {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  assert.equal(
    classifyThreadAckOnlyPostDisposition(thatThread, opts)
      .ackOnlyPostDisposition,
    true,
  );
  assert.equal(
    classifyThreadAckOnlyPostDisposition(itThread, opts).ackOnlyPostDisposition,
    true,
  );
});

test('classifyThreadAckOnlyPostDisposition safely rejects the "Thanks for the fix." opening combined with the third closure shape (self-critique, E2 pass, #2858)', () => {
  // `CODERABBIT_ACK_OPENING_RE`'s own doc comment cites "Thanks for the
  // fix." as a real observed opening. Paired with the third-form
  // closure, this is rejected: the opening match stops right after
  // "Thanks", so the rest of that same sentence (" for the fix.") lands
  // inside the opening-to-closure gap and its leading whitespace breaks
  // the lead-in whitelist's `^[.!]` anchor. This fails CLOSED (safe) --
  // guard 6's own stated philosophy explicitly accepts rejecting an
  // unobserved-but-legitimate combination -- but pins the current,
  // intentional behavior so a future edit that changes it is a visible
  // decision, not a silent one.
  const thread = {
    id: 'thread-thanks-for-fix-plus-third-form',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'TF-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'TF-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user` Thanks for the fix. Commit `abc1234` addresses ' +
            'the template concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a negation adverb immediately before "addresses" in the lead-in (Codex round 10, #2868)', () => {
  // Codex's round-10 finding on PR #2868: hedge words (guards 5, 7) say
  // something was done to a DEGREE; negation words say it was NOT done
  // at all -- a stronger inversion, not a hedging variant. "The fix
  // never addresses the security concern.\n\n🐇 ✓" matched: "never" sits
  // immediately before "addresses" the same way a hedge adverb would,
  // but neither hedge enumeration includes negation words, so every
  // guard passed it through untouched. This is Codex's exact
  // adversarial example.
  const thread = {
    id: 'thread-negation-never-addresses',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'NV-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'NV-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. The fix never addresses the ' +
            'security concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a "no longer addresses" negation idiom immediately before "addresses" (regression guard, #2858)', () => {
  // Same class as the round-10 finding, with a different negation
  // member (the two-word idiom "no longer") to confirm the fix is not
  // overfit to "never" alone. Copilot's round-12 review flagged the
  // original version of this test: its fixture used "does not
  // addresses" (ungrammatical -- "does not address" is the correct verb
  // form), which placed the negation word immediately before the
  // literal "addresses" token this regex matches but did not read as
  // real English. "No longer addresses" is grammatical and exercises
  // the `no\s+longer` idiom directly.
  const thread = {
    id: 'thread-negation-no-longer-addresses',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'NT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'NT-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This no longer addresses the ' +
            'wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects "seldom" before the closure verb (Codex round 12, #2868)', () => {
  // Codex's round-12 finding on PR #2868: the initial negation
  // enumeration (round 10) omitted "seldom", a negative-frequency
  // adverb in the same class as "rarely"/"hardly" already covered. This
  // is Codex's exact adversarial example.
  const thread = {
    id: 'thread-negation-seldom-addresses',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'SL-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'SL-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. The fix seldom addresses the ' +
            'security concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects the "in no way" and "by no means" negation idioms (self-critique, same pass as round 12, #2858)', () => {
  // Widened alongside the "seldom" fix rather than waiting for each
  // idiom to surface as its own review round.
  const opts = {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  const mkThread = (id: string, body: string) => ({
    id,
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: `${id}-1`,
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: `${id}-2`,
          author: { login: 'coderabbitai[bot]' },
          body,
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  });

  const inNoWay = mkThread(
    'thread-negation-in-no-way',
    '`@user`, confirmed. This in no way addresses the wording ' +
      'concern.\n\n🐇 ✓',
  );
  const byNoMeans = mkThread(
    'thread-negation-by-no-means',
    '`@user`, confirmed. This by no means addresses the wording ' +
      'concern.\n\n🐇 ✓',
  );

  assert.equal(
    classifyThreadAckOnlyPostDisposition(inNoWay, opts).ackOnlyPostDisposition,
    false,
  );
  assert.equal(
    classifyThreadAckOnlyPostDisposition(byNoMeans, opts)
      .ackOnlyPostDisposition,
    false,
  );
});

test('classifyThreadAckOnlyPostDisposition rejects an epistemic adverb casting doubt on the acknowledgment (self-critique, same pass as round 12, #2858)', () => {
  // A fourth closed enumeration added proactively rather than waiting
  // for a review round: epistemic adverbs cast doubt on whether the
  // claimed fix genuinely happened at all -- neither a degree (hedge)
  // nor an outright denial (negation). "This supposedly addresses the
  // concern" reads as the acknowledgment itself questioning its own
  // claim.
  const thread = {
    id: 'thread-epistemic-supposedly-addresses',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'EP-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'EP-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This supposedly addresses the ' +
            'wording concern.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects "perhaps" and "possibly" as missing epistemic qualifiers (Codex round 13, #2868)', () => {
  // Codex's round-13 finding on PR #2868: the initial epistemic
  // enumeration (added proactively alongside round 12) omitted the
  // common qualifiers "perhaps"/"possibly"/"maybe"/"presumably". This is
  // Codex's exact adversarial example plus one additional member from
  // its own suggested list.
  const opts = {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  };
  const mkThread = (id: string, body: string) => ({
    id,
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: `${id}-1`,
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: `${id}-2`,
          author: { login: 'coderabbitai[bot]' },
          body,
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  });

  const perhaps = mkThread(
    'thread-epistemic-perhaps',
    '`@user`, confirmed. The fix perhaps addresses the security ' +
      'concern.\n\n🐇 ✓',
  );
  const possibly = mkThread(
    'thread-epistemic-possibly',
    '`@user`, confirmed. The fix possibly addresses the security ' +
      'concern.\n\n🐇 ✓',
  );

  assert.equal(
    classifyThreadAckOnlyPostDisposition(perhaps, opts).ackOnlyPostDisposition,
    false,
  );
  assert.equal(
    classifyThreadAckOnlyPostDisposition(possibly, opts).ackOnlyPostDisposition,
    false,
  );
});

test('classifyThreadAckOnlyPostDisposition rejects a compact conjunction-joined finding within the token cap (Codex round 13, #2868)', () => {
  // Codex's round-13 finding on PR #2868: the round-7 token cap alone
  // does not close every conjunction-joined bypass -- a COMPACT
  // construction fits within the `{0,3}` budget where round 7's
  // original 5-token example did not. "This addresses the concern but
  // raises concerns.\n\n🐇 ✓" consumes "concern", "but", "raises" as
  // three modifier tokens (within budget) and reaches the second,
  // plural "concerns" as the closure target. This is Codex's exact
  // adversarial example.
  const thread = {
    id: 'thread-conjunction-compact-but-raises',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'CC-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'CC-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the concern but ' +
            'raises concerns.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a 2-token conjunction bypass demonstrating no finite token cap alone closes this class (self-critique, same pass as round 13, #2858)', () => {
  // Confirms the doc comment's own claim: tightening the token cap
  // cannot close this bypass class in general, since an even shorter
  // (2-token) variant exists. Only excluding coordinating conjunctions
  // themselves closes it.
  const thread = {
    id: 'thread-conjunction-two-token-yet',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'CY-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'CY-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@user`, confirmed. This addresses the concern yet ' +
            'concerns.\n\n🐇 ✓',
          createdAt: '2026-05-12T02:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

// #2927: a FOURTH ack shape -- observed byte-exact (fetched via the REST
// pulls/comments API) on kurone-kito/idd-skill#2921's review thread
// `discussion_r3989223825`, already resolved independently by this
// repository's own resolve-review-thread.mjs before CodeRabbit replied,
// so (like the third shape's #2853 samples above) it carries no "Review
// thread resolved" trailer of its own. See the doc comment above
// `CODERABBIT_ACK_MATCHES_BEHAVIOR_CLOSURE_RE` for the full reasoning.

test('classifyThreadAckOnlyPostDisposition recognizes the "matches the requested behavior" closure shape (kurone-kito/idd-skill#2921, #2927)', () => {
  const thread = {
    id: 'thread-matches-requested-behavior',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MB-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MB-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The fix matches the requested ' +
            'behavior. The default fixture now uses the permissive ' +
            'zero-parseable-run-ID path.\n\n🐇 ✅\n\n_You are ' +
            'interacting with an AI system._\n\n<!-- This is an ' +
            'auto-generated reply by CodeRabbit -->',
          createdAt: '2026-09-11T00:00:00Z',
          updatedAt: '2026-09-11T00:00:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test('classifyThreadAckOnlyPostDisposition rejects a hedge adverb immediately before "matches" (AC3, #2927)', () => {
  // AC3 (#2927): a reply using similar vocabulary but actually hedging
  // the outcome must not be misclassified as ack-only. Reuses the same
  // closed hedge-adverb enumeration guards 5/8/9 already apply before
  // "addresses", via an identical negative lookbehind before "matches".
  const thread = {
    id: 'thread-matches-hedge-partially',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MH-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MH-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. This partially matches the ' +
            'requested behavior.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:05:00Z',
          updatedAt: '2026-09-11T00:05:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a proximity-adverb hedge ("almost") immediately before "matches" (Copilot review, #2927, round 4)', () => {
  // Copilot's round-4 finding: `CODERABBIT_ACK_HEDGE_WORDS_SOURCE`
  // omitted proximity adverbs ("almost"/"nearly") -- the same hedged,
  // non-committal degree semantic as "partially"/"mostly" already in
  // the enumeration, just a different lexical subclass. "The fix
  // almost matches the requested behavior." states an explicitly
  // incomplete fix and previously passed the pre-"matches" lookbehind
  // unnoticed.
  const thread = {
    id: 'thread-matches-hedge-almost',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MA-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MA-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The fix almost matches the ' +
            'requested behavior.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:50:00Z',
          updatedAt: '2026-09-11T00:50:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a negation adverb immediately before "matches" (AC3, #2927)', () => {
  const thread = {
    id: 'thread-matches-negation-never',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MN-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MN-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. This never matches the requested ' +
            'behavior.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:10:00Z',
          updatedAt: '2026-09-11T00:10:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a contrastive-adjective variant that no longer matches the fixed closure phrase (AC3, #2927)', () => {
  // AC3 (#2927)'s own named example: "matches a different requested
  // behavior" is not a hedge or negation word immediately before
  // "matches", but the fixed phrase `CODERABBIT_ACK_MATCHES_BEHAVIOR_
  // CLOSURE_RE` requires ("matches the requested behavior") has no
  // internal gap for "different" to occupy -- the substitution simply
  // fails to match the literal phrase at all, unlike the third shape's
  // "addresses the [gap] concern", which needs an explicit guard for
  // this same class (residual gap (a) above).
  const thread = {
    id: 'thread-matches-contrastive-different',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MC-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MC-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. This matches a different ' +
            'requested behavior.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:15:00Z',
          updatedAt: '2026-09-11T00:15:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects an unrelated trailing sentence after "matches the requested behavior" (#2927)', () => {
  // The trailing sentence permitted after the closure phrase is an
  // EXACT literal match of the one real #2921 sample's own continuation
  // text, not a general grammar (Copilot review, #2927 -- see the doc
  // comment above `CODERABBIT_ACK_MATCHES_BEHAVIOR_CLOSURE_RE`). A
  // completely unrelated sentence, however clean, simply is not that
  // literal string, so the optional group fails to match; this fixture
  // has no boilerplate immediately after "behavior." either, so the
  // immediate-tail fallback also misses.
  const thread = {
    id: 'thread-matches-trailing-unrelated',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MT-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MT-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The fix matches the requested ' +
            'behavior. The quick brown fox jumps over the lazy dog ' +
            'again today.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:20:00Z',
          updatedAt: '2026-09-11T00:20:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a differently-worded trailing sentence after "matches the requested behavior" (#2927)', () => {
  // A paraphrased trailing sentence -- plausible, similar topic, but not
  // byte-identical to the one real sample's literal continuation text
  // -- is rejected the same way any other non-matching text is: the
  // literal match requires the exact observed string, not "a sentence
  // about the fix" in general.
  const thread = {
    id: 'thread-matches-trailing-comma',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MG-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MG-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The fix matches the requested ' +
            'behavior. The default fixture, unfortunately, still ' +
            'needs a follow-up.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:25:00Z',
          updatedAt: '2026-09-11T00:25:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition rejects a second free sentence appended after a would-be trailing sentence, before the boilerplate tail (#2927)', () => {
  // Even a body that starts its post-closure text with words resembling
  // the real sample ("The default fixture now uses...") is rejected the
  // moment it diverges into a second, genuinely new sentence ("However,
  // a related issue remains.") before the boilerplate tail: the
  // permitted trailing text is the ONE exact literal sentence, followed
  // immediately by the tail, with nothing else admitted in between --
  // the same "no bare end-of-body fallback" discipline guard 3
  // established for the third shape, now enforced by exact-match rather
  // than a general grammar.
  const thread = {
    id: 'thread-matches-trailing-second-sentence',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MS-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MS-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The fix matches the requested ' +
            'behavior. The default fixture now uses a workaround. ' +
            'However, a related issue remains.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:30:00Z',
          updatedAt: '2026-09-11T00:30:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test('classifyThreadAckOnlyPostDisposition recognizes the "matches the requested behavior" closure with no trailing sentence at all ("this" lead-in, #2927)', () => {
  // Variant of the real #2921 sample with no trailing sentence between
  // the closure phrase and the tail (guard 3's original immediate-
  // boilerplate fallback still applies when the optional trailing-
  // sentence group is absent), and the lead-in whitelist's bare "this"
  // pronoun branch instead of "The fix" -- both already supported
  // unchanged by the reused `CODERABBIT_ACK_CLOSURE_LEADIN_RE`. Also
  // exercises the pre-existing ✓ sign-off variant alongside this shape,
  // confirming the ✅ widening above did not narrow it.
  const thread = {
    id: 'thread-matches-no-trailing-sentence',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'ML-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'ML-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. This matches the requested ' +
            'behavior.\n\n🐇 ✓\n\n_You are interacting with an AI ' +
            'system._\n\n<!-- This is an auto-generated reply by ' +
            'CodeRabbit -->',
          createdAt: '2026-09-11T00:35:00Z',
          updatedAt: '2026-09-11T00:35:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, true);
});

test("classifyThreadAckOnlyPostDisposition rejects a reply combining both the third and fourth shapes' closure vocabulary in one body (Copilot review, #2927)", () => {
  // Copilot's original finding on this PR (round 1): a permissive
  // trailing-sentence GRAMMAR could absorb "addresses the security
  // concern." as innocuous filler -- but that exact substring is ALSO a
  // structurally valid `CODERABBIT_ACK_ADDRESSES_CLOSURE_RE` match
  // (genuine boilerplate immediately follows it), and
  // `isKnownAdvisoryAckTemplate` used to commit to that first
  // structural match, whose own lead-in (spanning the entire preceding
  // "matches..." sentence) then failed the whitelist, short-circuiting
  // to `false` without ever trying the fourth shape's own, separately
  // valid, match. Now fixed two ways that both hold even after round 2
  // replaced the trailing-sentence grammar with an exact literal match
  // (see the doc comment above `CODERABBIT_ACK_MATCHES_BEHAVIOR_
  // CLOSURE_RE`): `isKnownAdvisoryAckTemplate` tries each closure form
  // independently (still relevant on its own terms), and "The default
  // fixture addresses the security concern." is simply not the one
  // literal sentence the trailing slot now accepts, so this combination
  // stays rejected for two independent reasons.
  const thread = {
    id: 'thread-matches-combined-with-addresses',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MX-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MX-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The fix matches the requested ' +
            'behavior. The default fixture addresses the security ' +
            'concern.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:40:00Z',
          updatedAt: '2026-09-11T00:40:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

test("classifyThreadAckOnlyPostDisposition rejects a contrastive adjective inside the fourth shape's own lead-in (Copilot review, #2927, round 2)", () => {
  // Copilot's round-2 finding: reusing the shared
  // `CODERABBIT_ACK_CLOSURE_LEADIN_RE` for this fourth shape would
  // import that regex's own pre-existing gap (guard 7 excludes hedge/
  // negation/epistemic words from its "the ..." branch but not
  // CONTRASTIVE adjectives -- the same residual gap (a) documented for
  // the third shape). "The wrong fix" would otherwise pass that shared
  // branch ("the" + "wrong" + "fix", within its 1-2 word budget) even
  // though "wrong fix" plausibly signals a substantive problem. This
  // fourth shape now uses its own, narrower `CODERABBIT_ACK_MATCHES_
  // LEADIN_RE` (bare pronoun or the exact literal "the fix" only), so
  // "The wrong fix" fails to match that literal phrase at all.
  const thread = {
    id: 'thread-matches-leadin-contrastive-wrong',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'MW-1',
          author: { login: 'idd-bot' },
          body: '**Accepted** — done.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'MW-2',
          author: { login: 'coderabbitai[bot]' },
          body:
            '`@kurone-kito`, thanks. The wrong fix matches the ' +
            'requested behavior.\n\n🐇 ✅',
          createdAt: '2026-09-11T00:45:00Z',
          updatedAt: '2026-09-11T00:45:00Z',
        },
      ],
    },
  };

  const classification = classifyThreadAckOnlyPostDisposition(thread, {
    iddAgentLogins: ['idd-bot'],
    advisoryBotLogins: ['coderabbitai[bot]'],
  });

  assert.equal(classification.ackOnlyPostDisposition, false);
});

// Codex review findings on this PR (#2014), both verified against source
// before accepting.

test('the anchor-set fix honors the [bot]-suffix cross-product (Codex P1, #2014)', () => {
  // `iddAgentLogins` carries GitHub's suffixed `dual-bot[bot]` author-login
  // form while `advisoryBotLogins` is configured with the supported
  // suffixless `dual-bot` form (or vice versa) -- a plain `Set.has` lookup
  // would miss the match and let the advisory bot anchor a disposition
  // anyway. The exclusion must use the same suffix-normalized identity
  // (`isConfiguredAdvisoryBotLogin`) both producers already use elsewhere.
  const make = (iddAgentLogin: string, advisoryBotLogin: string) => {
    const thread = {
      id: 'thread-dual-bot-suffix',
      isResolved: true,
      updatedAt: '',
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: 'TC-1',
            author: { login: 'reviewer-a' },
            body: 'please double check this',
            createdAt: '2026-05-12T00:00:00Z',
            updatedAt: '2026-05-12T00:00:00Z',
          },
          {
            id: 'TC-2',
            // GitHub always reports a bot's actual login with the [bot]
            // suffix; the configured `iddAgentLogins`/`advisoryBotLogins`
            // values below may or may not match this literally.
            author: { login: 'dual-bot[bot]' },
            body: '**Accepted** — looks fine.',
            lastEditedAt: null,
            createdAt: '2026-05-12T00:30:00Z',
            updatedAt: '2026-05-12T00:30:00Z',
          },
          {
            id: 'TC-3',
            author: { login: 'coderabbitai[bot]' },
            body: 'Thanks for confirming.',
            createdAt: '2026-05-12T02:00:00Z',
            updatedAt: '2026-05-12T02:00:00Z',
          },
        ],
      },
    };

    const dispositionSummary = summarizeDispositionEvidenceForGate(
      { comments: [], threads: [thread] },
      {
        iddAgentLogins: [iddAgentLogin],
        advisoryBotLogins: [advisoryBotLogin, 'coderabbitai[bot]'],
        snapshotBoundaryAt: '2026-05-12T01:00:00Z',
      },
    );
    const activitySummary = buildActivitySnapshotSummary(
      { comments: [], reviews: [], threads: [thread], checks: [] },
      {
        trustedMarkerLogins: [iddAgentLogin],
        advisoryBotLogins: [advisoryBotLogin, 'coderabbitai[bot]'],
        advisoryBotLoginsSource: 'config',
        dispositionAuthorLogins: [iddAgentLogin],
      },
    );
    return { dispositionSummary, activitySummary };
  };

  // `iddAgentLogin` stays pinned to the actual GitHub-reported author form
  // (`dual-bot[bot]`) across both cases -- only `advisoryBotLogin`'s
  // suffix form varies, isolating the exclusion fix under test from the
  // unrelated (and already-suffix-consistent) disposition-author
  // recognition.
  for (const [iddAgentLogin, advisoryBotLogin] of [
    ['dual-bot[bot]', 'dual-bot'],
    ['dual-bot[bot]', 'dual-bot[bot]'],
  ] as const) {
    const { dispositionSummary, activitySummary } = make(
      iddAgentLogin,
      advisoryBotLogin,
    );
    assert.equal(
      dispositionSummary.missingThreads[0].ackOnlyPostDisposition,
      false,
      `advisory-bot config ${advisoryBotLogin} should exclude author dual-bot[bot] from anchoring`,
    );
    assert.deepEqual(
      activitySummary.ackOnly.items,
      [],
      `advisory-bot config ${advisoryBotLogin} should exclude author dual-bot[bot] from anchoring`,
    );
  }
});

test('the marker-recognition fix only anchors a rejection-confirmed reply on a still-resolved thread (Codex P2, #2014)', () => {
  // A thread carrying `**Rejection confirmed by maintainer**` that is later
  // reopened must stop anchoring the global post-disposition window --
  // `hasFreshDisposition` already stops recognizing the marker once a
  // thread is reopened; the global ack-only anchor must not leak a stale
  // disposition from a reopened thread into an unrelated new advisory-bot
  // comment's classification.
  const reopenedThread = {
    id: 'thread-reopened-rejection-confirmed',
    isResolved: false,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'RO-1',
          author: { login: 'reviewer-a' },
          body: 'please reconsider this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'RO-2',
          author: { login: 'idd-bot' },
          body: '**Rejection confirmed by maintainer** — agreed, no action needed.',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T00:30:00Z',
        },
        {
          id: 'RO-3',
          author: { login: 'reviewer-a' },
          body: 'Actually, reopening -- I disagree now.',
          createdAt: '2026-05-12T01:00:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
        },
      ],
    },
  };
  const newFinding = {
    id: 'C-NEW',
    author: { login: 'coderabbitai[bot]' },
    body: 'New finding: consider tightening this check.',
    createdAt: '2026-05-12T02:00:00Z',
    updatedAt: '2026-05-12T02:00:00Z',
  };

  const activitySummary = buildActivitySnapshotSummary(
    {
      comments: [newFinding],
      reviews: [],
      threads: [reopenedThread],
      checks: [],
    },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  // The stale rejection-confirmed reply on the now-reopened thread must not
  // anchor a post-disposition window at all, so CodeRabbit's brand-new
  // finding is genuine new activity, not a misclassified courtesy ack.
  assert.equal(activitySummary.ackOnly.dispositionsPresent, false);
  assert.deepEqual(activitySummary.ackOnly.items, []);
});

test('a top-level rejection-confirmed comment does not anchor the ack-only window (Copilot, #2014 PR #2029)', () => {
  // `**Rejection confirmed by maintainer**` is only a valid disposition when
  // it is a reply on a resolved review thread (`isRejectionConfirmedDisposition`'s
  // doc comment). A plain top-level PR comment has no thread/resolved
  // concept to validate the marker against, so it must NOT open the
  // post-disposition ack-only window -- matching
  // `summarizeDispositionEvidenceForGate`'s regular-comment pool
  // (`dispositionComments`), which has only ever recognized
  // `isDispositionComment` (`**Accepted**`/`**Rejected**`) for non-thread
  // comments. Recognizing the marker here too would let a misplaced/quoted
  // marker on an ordinary issue comment open the PR-wide ack window and
  // suppress a genuinely new advisory-bot finding below.
  const misplacedMarker = {
    id: 'TL-1',
    author: { login: 'idd-bot' },
    body: '**Rejection confirmed by maintainer** — agreed, no action needed.',
    lastEditedAt: null,
    createdAt: '2026-05-12T00:00:00Z',
    updatedAt: '2026-05-12T00:00:00Z',
  };
  const newFinding = {
    id: 'TL-2',
    author: { login: 'coderabbitai[bot]' },
    body: 'New finding: consider tightening this check.',
    createdAt: '2026-05-12T01:00:00Z',
    updatedAt: '2026-05-12T01:00:00Z',
  };

  const activitySummary = buildActivitySnapshotSummary(
    {
      comments: [misplacedMarker, newFinding],
      reviews: [],
      threads: [],
      checks: [],
    },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  // No valid disposition anchor exists at the top level, so CodeRabbit's
  // new finding is genuine new activity, not a misclassified courtesy ack.
  assert.equal(activitySummary.ackOnly.dispositionsPresent, false);
  assert.deepEqual(activitySummary.ackOnly.items, []);
  assert.equal(
    activitySummary.effective.maxActivityUpdatedAt,
    '2026-05-12T01:00:00Z',
  );
});

test('reviewCurrency rejects an edited rejection-confirmed marker as an ack-only anchor (#3249)', () => {
  // The maintainer's `**Rejection confirmed by maintainer**` reply is
  // posted at 00:30 but edited afterward (e.g. a typo fix). Its edit state
  // is explicit, so the marker is not trusted as a disposition anchor even
  // though its effective activity is later than the advisory-bot reply.
  const thread = {
    id: 'thread-edited-rejection-confirmed',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'ERC-1',
          author: { login: 'reviewer-a' },
          body: 'please reconsider this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'ERC-2',
          author: { login: 'idd-bot' },
          body: '**Rejection confirmed by maintainer** — agreed, no action needed.',
          lastEditedAt: '2026-05-12T01:30:00Z',
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T01:30:00Z',
        },
        {
          id: 'ERC-3',
          author: { login: 'coderabbitai[bot]' },
          body: 'Actually, one more concern before this closes.',
          createdAt: '2026-05-12T01:00:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
        },
      ],
    },
  };

  const dispositionSummary = summarizeDispositionEvidenceForGate(
    { comments: [], threads: [thread] },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      snapshotBoundaryAt: '2026-05-12T01:00:00Z',
    },
  );
  const activitySummary = buildActivitySnapshotSummary(
    { comments: [], reviews: [], threads: [thread], checks: [] },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  // The external finding is at the snapshot boundary, so it is not a
  // current blocker for the disposition gate. This assertion only confirms
  // the edited marker does not become the review-currency anchor below.
  assert.equal(dispositionSummary.route, 'proceed');
  assert.equal(dispositionSummary.blockingCount, 0);
  assert.equal(activitySummary.ackOnly.dispositionsPresent, false);
  assert.equal(activitySummary.ackOnly.latestDispositionAt, 'none');
  assert.deepEqual(activitySummary.ackOnly.items, []);
});

test('reviewCurrency rejects an edited ordinary Accepted marker as an ack-only anchor (#3249)', () => {
  // Ordinary `**Accepted**`/`**Rejected**` markers are trust-bearing too.
  // An explicit edit therefore removes the marker from the ack-only anchor
  // set rather than falling back to its createdAt.
  const thread = {
    id: 'thread-edited-accepted',
    isResolved: true,
    updatedAt: '',
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'AC-1',
          author: { login: 'reviewer-a' },
          body: 'please double check this',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'AC-2',
          author: { login: 'idd-bot' },
          body: '**Accepted** — looks fine.',
          lastEditedAt: '2026-05-12T02:00:00Z',
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
        },
        {
          id: 'AC-3',
          author: { login: 'coderabbitai[bot]' },
          body: '`@kurone-kito`, confirmed. Thanks for the fix.\n\n✅ Review thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->',
          createdAt: '2026-05-12T01:00:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
        },
      ],
    },
  };

  const activitySummary = buildActivitySnapshotSummary(
    { comments: [], reviews: [], threads: [thread], checks: [] },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  assert.equal(activitySummary.ackOnly.dispositionsPresent, false);
  assert.equal(activitySummary.ackOnly.latestDispositionAt, 'none');
  assert.deepEqual(activitySummary.ackOnly.items, []);
});

// Round 36 field feedback (#3194): a live-status digest edit was still
// counting as PR activity in `buildActivitySnapshotSummary`'s raw and
// `effective` ceilings, contradicting
// idd-overview-appendix.instructions.md's documented rule that a digest
// edit must never perturb review-currency -- `isOperationalOrDigestCommentForGate`
// already excluded it for `summarizeRegularCommentsForGate` /
// `summarizeDispositionEvidenceForGate`, but `buildActivitySnapshotSummary`'s
// own `filteredComments` never checked the digest marker at all.
test('buildActivitySnapshotSummary excludes a live-status digest edit from both activity ceilings', () => {
  const genuineComment = {
    id: 'D-1',
    author: { login: 'reviewer-a' },
    body: 'Please also cover the edge case where the input is empty.',
    createdAt: '2026-05-12T00:00:00Z',
    updatedAt: '2026-05-12T00:00:00Z',
  };
  const digestEdit = {
    id: 'D-2',
    // The digest is posted by the same trusted IDD agent that holds the
    // claim -- exclusion here does depend on that (issue #3337 gates the
    // digest branch on `trustedMarkerLogins`); see the untrusted-author
    // counterpart test below for the inverted case.
    author: { login: 'idd-bot' },
    body: `${LIVE_STATUS_DIGEST_MARKER}\n\n| Field | Value |\n| --- | --- |\n| Phase | still waiting |`,
    createdAt: '2026-05-12T02:00:00Z',
    updatedAt: '2026-05-12T03:00:00Z',
  };

  const activitySummary = buildActivitySnapshotSummary(
    {
      comments: [genuineComment, digestEdit],
      reviews: [],
      threads: [],
      checks: [],
    },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: [],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  // The digest edit's own updatedAt (03:00) postdates the genuine comment
  // (00:00) -- if it were still counted, it would incorrectly become both
  // ceilings' anchor. It must be excluded entirely, from both the raw and
  // effective ceilings and their paired comment counts.
  assert.equal(activitySummary.maxActivityUpdatedAt, '2026-05-12T00:00:00Z');
  assert.equal(
    activitySummary.effective.maxActivityUpdatedAt,
    '2026-05-12T00:00:00Z',
  );
  assert.equal(activitySummary.counts.comments, 1);
  assert.equal(activitySummary.effective.totalItemCount, 1);
});

// Negative case for the same fix: the digest marker must be recognized only
// on the comment's first line (fail-closed, matching
// `isOperationalOrDigestCommentForGate`'s `firstLine` check) -- a comment
// that merely mentions the marker text on a later line is not a digest edit
// and must still count as genuine activity.
test('buildActivitySnapshotSummary still counts a comment that only mentions the digest marker on a later line', () => {
  const mentionsMarkerLater = {
    id: 'D-3',
    author: { login: 'idd-bot' },
    body: `Note: see the digest format below, not a typo.\n${LIVE_STATUS_DIGEST_MARKER}`,
    createdAt: '2026-05-12T04:00:00Z',
    updatedAt: '2026-05-12T04:00:00Z',
  };

  const activitySummary = buildActivitySnapshotSummary(
    { comments: [mentionsMarkerLater], reviews: [], threads: [], checks: [] },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: [],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  assert.equal(activitySummary.maxActivityUpdatedAt, '2026-05-12T04:00:00Z');
  assert.equal(
    activitySummary.effective.maxActivityUpdatedAt,
    '2026-05-12T04:00:00Z',
  );
  assert.equal(activitySummary.counts.comments, 1);
});

// #3337: reverses the pre-#3337 "unconditional, not gated by
// trustedMarkerLogins" digest exclusion this test used to pin. A digest is
// only ever the posting agent's own activity, so an author outside
// `trustedMarkerLogins` (a genuine stranger, never configured as trusted)
// gets no special treatment at all -- their digest-marker-shaped comment now
// counts as ordinary activity requiring disposition, exactly like any other
// comment from that author. The trusted-author case above is unchanged.
test('buildActivitySnapshotSummary counts a digest-marker-shaped first line from an untrusted author as activity', () => {
  const untrustedDigestShaped = {
    id: 'D-4',
    author: { login: 'not-a-trusted-marker-actor' },
    body: `${LIVE_STATUS_DIGEST_MARKER}\n\nspoofed digest body`,
    createdAt: '2026-05-12T05:00:00Z',
    updatedAt: '2026-05-12T05:00:00Z',
  };
  const genuineComment = {
    id: 'D-5',
    author: { login: 'reviewer-a' },
    body: 'Genuine review comment.',
    createdAt: '2026-05-12T00:00:00Z',
    updatedAt: '2026-05-12T00:00:00Z',
  };

  const activitySummary = buildActivitySnapshotSummary(
    {
      comments: [genuineComment, untrustedDigestShaped],
      reviews: [],
      threads: [],
      checks: [],
    },
    {
      trustedMarkerLogins: ['idd-bot'],
      advisoryBotLogins: [],
      advisoryBotLoginsSource: 'config',
      dispositionAuthorLogins: ['idd-bot'],
    },
  );

  assert.equal(activitySummary.maxActivityUpdatedAt, '2026-05-12T05:00:00Z');
  assert.equal(
    activitySummary.effective.maxActivityUpdatedAt,
    '2026-05-12T05:00:00Z',
  );
  assert.equal(activitySummary.counts.comments, 2);
  assert.equal(activitySummary.effective.totalItemCount, 2);
});

// #3337: `summarizeRegularCommentsForGate` mirrors `buildActivitySnapshotSummary`'s
// trust-gated digest exclusion -- a trusted author's digest stays excluded,
// but a genuine stranger's digest-marker-shaped comment now counts as an
// ordinary unreplied regular comment.
test('summarizeRegularCommentsForGate excludes a trusted author digest but counts an untrusted author digest as unreplied', () => {
  const comments = [
    {
      id: 'RC-1',
      author: { login: 'idd-bot' },
      body: `${LIVE_STATUS_DIGEST_MARKER}\n\n| Field | Value |`,
      createdAt: '2026-05-12T00:00:00Z',
      updatedAt: '2026-05-12T00:00:00Z',
    },
    {
      id: 'RC-2',
      author: { login: 'not-a-trusted-marker-actor' },
      body: `${LIVE_STATUS_DIGEST_MARKER}\n\n| Field | Value |`,
      createdAt: '2026-05-12T01:00:00Z',
      updatedAt: '2026-05-12T01:00:00Z',
    },
  ];

  const summary = summarizeRegularCommentsForGate(comments, {
    iddAgentLogins: [],
    trustedMarkerLogins: ['idd-bot'],
  });

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['RC-2'],
  );
});

// #3337: the digest branch must exclude on `trustedMarkerLogins.has(login)
// || iddAgentLogins.has(login)`, never `trustedMarkerLogins` alone --
// otherwise a digest posted by an `iddAgentLogins` member outside the
// trusted set would wrongly count as a genuine IDD reply and advance the
// `lastIddReplyAt` watermark past earlier, still-outstanding human
// feedback.
test('a digest by an iddAgentLogins member outside trustedMarkerLogins never advances lastIddReplyAt', () => {
  const humanComment = {
    id: 'REG-1',
    author: { login: 'reviewer-a' },
    body: 'Early feedback that must stay outstanding.',
    createdAt: '2026-05-12T00:00:00Z',
    updatedAt: '2026-05-12T00:00:00Z',
  };
  const agentDigest = {
    id: 'REG-2',
    author: { login: 'agent-x' },
    body: `${LIVE_STATUS_DIGEST_MARKER}\n\n| Field | Value |`,
    createdAt: '2026-05-12T01:00:00Z',
    updatedAt: '2026-05-12T01:00:00Z',
  };

  const summary = summarizeRegularCommentsForGate([humanComment, agentDigest], {
    iddAgentLogins: ['agent-x'],
    trustedMarkerLogins: [],
  });

  assert.equal(summary.count, 1);
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ['REG-1'],
  );
});

test('an edited or edit-state-unresolved IDD disposition never advances the regular-comment watermark (#3249)', () => {
  const summarize = (lastEditedAt?: string | null) =>
    summarizeRegularCommentsForGate(
      [
        {
          id: 'REG-DISPOSITION-1',
          author: { login: 'reviewer-a' },
          body: 'Earlier feedback must remain outstanding.',
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T00:00:00Z',
        },
        {
          id: 'REG-DISPOSITION-2',
          author: { login: 'idd-bot' },
          body: '**Accepted** — the implementation is correct.',
          createdAt: '2026-05-12T01:00:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
          ...(lastEditedAt === undefined ? {} : { lastEditedAt }),
        },
      ],
      { iddAgentLogins: ['idd-bot'], trustedMarkerLogins: ['idd-bot'] },
    );

  for (const summary of [
    summarize('2026-05-12T02:00:00Z'),
    summarize(undefined),
  ]) {
    assert.equal(summary.count, 1);
    assert.equal(summary.items[0].id, 'REG-DISPOSITION-1');
  }

  assert.equal(summarize(null).count, 0);
});

// Same regression, on the disposition-evidence side: if the digest branch
// excluded only on `trustedMarkerLogins`, `agent-x`'s digest would wrongly
// enter `agentReplyComments` and clear the human comment as a
// presence-only reply (#2139) -- it must stay outstanding instead.
test('a digest by an iddAgentLogins member outside trustedMarkerLogins never pairs as a clearing reply', () => {
  const humanComment = {
    id: 'REG-3',
    createdAt: '2026-05-12T00:00:00Z',
    body: 'Please double-check the error-handling path here.',
    author: { login: 'reviewer-a' },
  };
  const agentDigest = {
    id: 'REG-4',
    createdAt: '2026-05-12T01:00:00Z',
    updatedAt: '2026-05-12T01:00:00Z',
    body: `${LIVE_STATUS_DIGEST_MARKER}\n\n| Field | Value |`,
    author: { login: 'agent-x' },
  };

  const summary = summarizeDispositionEvidenceForGate(
    { comments: [humanComment, agentDigest], threads: [] },
    {
      iddAgentLogins: ['agent-x'],
      trustedMarkerLogins: [],
      advisoryBotLogins: [],
    },
  );

  assert.equal(summary.route, 'return-to-e1');
  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.missingRegularComments[0].id, 'REG-3');
});

// #3249: a disposition with no verifiable edit state must not clear an
// advisory regular comment. Ordinary non-disposition replies remain eligible
// for the human presence-only route, but a trust-bearing disposition is
// accepted only when GitHub explicitly reports `lastEditedAt: null`.
test('an edit-state-unresolved disposition never pairs as a clearing reply', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 'REG-UNKNOWN-1',
          createdAt: '2026-05-12T00:00:00Z',
          body: 'The advisory review still needs a disposition.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 'REG-UNKNOWN-2',
          createdAt: '2026-05-12T01:00:00Z',
          body: '**Accepted** — the implementation is correct.',
          author: { login: 'idd-bot' },
          // Missing lastEditedAt is the explicit edit-state-unresolved case.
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
  assert.equal(summary.reason, 'missing-disposition-evidence');
  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.missingRegularComments[0].id, 'REG-UNKNOWN-1');
});

test('an edited or edit-state-unresolved AMD marker never pairs as a clearing reply (#3249)', () => {
  const summarize = (lastEditedAt?: string) =>
    summarizeDispositionEvidenceForGate(
      {
        comments: [
          {
            id: 'REG-AMD-1',
            createdAt: '2026-05-12T00:00:00Z',
            body: 'The advisory review still needs a disposition.',
            author: { login: 'reviewer-a' },
          },
          {
            id: 'REG-AMD-2',
            createdAt: '2026-05-12T01:00:00Z',
            body: '**Awaiting maintainer decision** — the implementation is correct.',
            author: { login: 'idd-bot' },
            ...(lastEditedAt === undefined ? {} : { lastEditedAt }),
          },
        ],
        threads: [],
      },
      { iddAgentLogins: ['idd-bot'], advisoryBotLogins: [] },
    );

  for (const summary of [summarize('2026-05-12T02:00:00Z'), summarize()]) {
    assert.equal(summary.route, 'return-to-e1');
    assert.equal(summary.reason, 'missing-disposition-evidence');
    assert.equal(summary.missingRegularCommentCount, 1);
    assert.equal(summary.missingRegularComments[0].id, 'REG-AMD-1');
  }
});

test('an ordinary IDD reply still clears a human regular comment', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 'REG-HUMAN-1',
          createdAt: '2026-05-12T00:00:00Z',
          body: 'Please address this human review comment.',
          author: { login: 'reviewer-a' },
        },
        {
          id: 'REG-HUMAN-2',
          createdAt: '2026-05-12T01:00:00Z',
          body: 'Fixed in the latest commit.',
          author: { login: 'idd-bot' },
          // Non-disposition human replies remain presence-only evidence.
        },
      ],
      threads: [],
    },
    { iddAgentLogins: ['idd-bot'], advisoryBotLogins: [] },
  );

  assert.equal(summary.route, 'proceed');
  assert.equal(summary.blockingCount, 0);
  assert.equal(summary.missingRegularCommentCount, 0);
});

// #2249: `summarizeDispositionEvidenceForGate`'s `missingRegularComments[].hint`
// only named the exact required literal prefix for the narrow #1833
// non-review-notice pairing. The far more common mistake -- an IDD-agent
// reply written as plain `Accepted — ...` with no bold markdown at all --
// fell into the same `missingRegularComments` list with no hint at all,
// even though `isDispositionComment` requires exactly `**Accepted**` /
// `**Rejected**`. This generalizes the hint to that plain-text case.
test('disposition evidence hints at the required literal prefix when a plain-text (no bold) reply exists', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'I found a potential off-by-one in `foo.mts` at line 42 — the loop bound should be `<=` to include the final element.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T01:00:00Z',
          // A real disposition attempt in substance, but no bold markdown
          // at all -- fails `isDispositionComment`.
          body: 'Accepted — looks correct.',
          author: { login: 'idd-bot' },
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
  assert.equal(
    summary.missingRegularComments[0].hint,
    MALFORMED_DISPOSITION_PREFIX_HINT,
  );
});

// #2249: a regular comment with no resemblance whatsoever to a disposition
// attempt (no later IDD-agent reply at all) must still carry no hint --
// the new generalized check must not become a blanket default.
test('disposition evidence does not hint an unrelated regular comment with no reply attempt', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'This looks like a genuine review finding with no reply yet.',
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

// #2249, Copilot review on PR #2383: `MALFORMED_DISPOSITION_PREFIX_RE` must
// not match a single-`*` near-miss (`*Accepted`, not a real bold-markdown
// attempt) or a longer word starting with the same prefix (`Acceptedly`),
// so the hint stays scoped to genuine near-miss disposition attempts.
test('disposition evidence does not hint from a single-asterisk or longer-word near-miss', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'I found a potential off-by-one in `foo.mts` at line 42 — the loop bound should be `<=` to include the final element.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T01:00:00Z',
          // Single leading `*`, not the required zero or two -- not a
          // real bold-markdown disposition attempt.
          body: '*Accepted — looks correct.',
          author: { login: 'idd-bot' },
        },
        {
          id: 3,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'A second, unrelated finding awaiting its own disposition.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 4,
          createdAt: '2026-05-12T01:00:00Z',
          // Starts with the literal word "Accepted" but continues into a
          // longer word -- not a disposition attempt at all.
          body: 'Acceptedly this needs more review before merging.',
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.missingRegularCommentCount, 2);
  for (const comment of summary.missingRegularComments) {
    assert.equal(comment.hint, undefined);
  }
});

// #2249, Copilot review on PR #2383: a human's outstanding comment never
// requires the bold `**Accepted**`/`**Rejected**` prefix (presence-only,
// #2139), so `MALFORMED_DISPOSITION_PREFIX_HINT` must never attach to a
// human missing comment even when a malformed reply exists somewhere in
// the thread. Two human comments, one malformed reply: the 1:1 pairing
// consumes the reply for the EARLIER comment (clearing it), leaving the
// LATER comment still missing -- it must get no hint, not a misleading
// one claiming it needs bold markdown it never required.
test('disposition evidence does not hint a still-missing human comment from a reply consumed by an earlier human comment', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          body: 'First human review comment awaiting a reply.',
          author: { login: 'reviewer-a' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T00:30:00Z',
          body: 'Second human review comment awaiting a reply.',
          author: { login: 'reviewer-b' },
        },
        {
          id: 3,
          createdAt: '2026-05-12T01:00:00Z',
          // Malformed (no bold), but presence-only suffices for a human
          // comment -- the 1:1 pairing consumes this for comment 1 (the
          // earlier of the two), leaving comment 2 still missing.
          body: 'Accepted — will follow up.',
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.missingRegularComments[0].authorLogin, 'reviewer-b');
  assert.equal(summary.missingRegularComments[0].hint, undefined);
});

// #2491: a correctly-phrased disposition (`**Accepted**`) that genuinely
// postdated the comment at reply time, but the bot then live-edited that
// same comment id afterward into a non-review notice -- bumping its
// `updatedAt` past the disposition's own timestamp. Neither #1833's
// wrong-phrase hint nor #2249's malformed-prefix hint applies (the
// disposition was never mis-phrased), so this must be the only source of
// a hint here.
test('disposition evidence hints at an edited-after-disposition notice when the bot live-edits a dispositioned comment', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          // Edited by the bot after the disposition below -- bumps
          // activityAt (updatedAt) past the disposition's own timestamp,
          // and the CURRENT body is now a non-review notice.
          updatedAt: '2026-05-12T02:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T01:00:00Z',
          // Well-formed and genuinely postdated the comment's original
          // review-finding content at reply time. #3249: `lastEditedAt:
          // null` is the minimized/genuinely-unedited shape -- without it
          // this disposition's edit state reads as `unknown`, which no
          // longer counts as evidence either.
          body: '**Accepted** — looks correct.',
          lastEditedAt: null,
          author: { login: 'idd-bot' },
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
  assert.equal(
    summary.missingRegularComments[0].hint,
    EDITED_AFTER_DISPOSITION_HINT,
  );
});

// The disposition must predate the comment's CURRENT activityAt, not just
// its createdAt -- a disposition posted AFTER the bot's edit (i.e. one that
// already satisfies the general 1:1 pairing) must not also spuriously carry
// this hint; the comment should not even be missing in that case.
test('disposition evidence does not hint edited-after-disposition when the disposition already postdates the edit', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T02:00:00Z',
          body: '**Accepted** — looks correct.',
          lastEditedAt: null,
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.missingRegularCommentCount, 0);
});

// A comment genuinely edited after a disposition (timing bound satisfied,
// same as the positive scenario) but whose CURRENT body is NOT a non-review
// notice must not pick up the hint -- `isAdvisoryNonReviewNotice` gates it
// to the exact scenario it diagnoses. Unlike the disjoint-timestamp fixture
// used elsewhere in this file, T0 < T1 <= T2 here so the timing bound alone
// is satisfied and cannot itself explain a missing hint -- only the
// notice-body gate can (#2491 critique finding 1: a prior version of this
// test used a disposition that predated the comment's own createdAt, which
// left the timing bound doing the suppressing instead).
test('disposition evidence does not hint edited-after-disposition when the current body is not a notice', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          // Edited after the disposition below, same as the positive
          // scenario -- but into ordinary follow-up prose, not a notice.
          updatedAt: '2026-05-12T02:00:00Z',
          body: 'Never mind, I found the actual line myself.',
          author: { login: 'chatgpt-codex-connector[bot]' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T01:00:00Z',
          body: '**Accepted** — looks correct.',
          lastEditedAt: null,
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.missingRegularComments[0].hint, undefined);
});

// Same timing shape as the positive scenario (T0 < T1 <= T2, current body
// IS a notice), but the comment's author is not a configured advisory bot
// login -- `isGateAdvisoryBotLogin` gates the hint to a genuine advisory-bot
// notice, not any comment that happens to contain rate-limit-shaped prose.
test('disposition evidence does not hint edited-after-disposition when the author is not a configured advisory bot', () => {
  const summary = summarizeDispositionEvidenceForGate(
    {
      comments: [
        {
          id: 1,
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
          body: 'You have reached your Codex usage limits for code reviews.',
          author: { login: 'a-human' },
        },
        {
          id: 2,
          createdAt: '2026-05-12T01:00:00Z',
          body: '**Accepted** — looks correct.',
          lastEditedAt: null,
          author: { login: 'idd-bot' },
        },
      ],
      threads: [],
    },
    {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );

  assert.equal(summary.missingRegularCommentCount, 1);
  assert.equal(summary.missingRegularComments[0].hint, undefined);
});

// #3339: the claimed-by grammar is case-insensitive (`/i`), so a trusted,
// otherwise well-formed first claim hand-composed with `supersedes: None`
// or `supersedes: NONE` used to parse successfully yet carry a
// non-lowercase token, which `applyClaimEvent` (reachable here via
// `resolveActiveClaim`) then silently ignored -- it activates a fresh
// claim only when `claim.supersedes === 'none'` exactly. Both
// `parseClaimComment` and the full `resolveActiveClaim` round trip must
// now treat each case variant as an ordinary fresh claim.
for (const supersedesToken of ['None', 'NONE']) {
  test(`parseClaimComment and resolveActiveClaim accept a first claim carrying supersedes: ${supersedesToken}`, () => {
    const body =
      `<!-- claimed-by: claude-x claim-1 supersedes: ${supersedesToken} ` +
      '2026-05-10T00:00:00Z branch: issue/1-fix -->\n\n' +
      '_claude-x: issue claim — IDD automation marker. Do not edit._';

    const parsed = parseClaimComment(body, '2026-05-10T00:00:00Z');
    assert.ok(parsed, `expected ${supersedesToken} to parse as a claim`);
    assert.equal(parsed?.supersedes, 'none');

    const active = resolveActiveClaim([
      {
        author: { login: 'claude-x' },
        body,
        createdAt: '2026-05-10T00:00:00Z',
        lastEditedAt: null,
      },
    ]);
    assert.ok(active, `expected ${supersedesToken} to activate the claim`);
    assert.equal(active?.claimId, 'claim-1');
    assert.equal(active?.agentId, 'claude-x');
  });
}

// A real claim ID must never be mistaken for a case-variant of the `none`
// sentinel and coerced away -- only the literal sentinel normalizes.
test('parseClaimComment leaves a real supersedes claim ID verbatim', () => {
  const body =
    '<!-- claimed-by: claude-y claim-2 supersedes: claim-NoneSuffix-1 ' +
    '2026-05-10T00:00:00Z branch: issue/2-fix -->\n\n' +
    '_claude-y: issue claim — IDD automation marker. Do not edit._';

  const parsed = parseClaimComment(body, '2026-05-10T00:00:00Z');
  assert.equal(parsed?.supersedes, 'claim-NoneSuffix-1');
});

// kurone-kito/idd-skill#3266: exhaustive same-second 3-way race.
//
// Before #3266, `sortClaimEvents` mixed a claim-id comparison into the
// same comparator used for `created_at`-second/time/index ordering, which
// is not transitive whenever a non-claim event (here, each session's own
// activation-nonce) shares a `created_at` second with two same-second
// competing claims. This generates every valid interleaving of 3
// same-second claims plus 3 same-second activation-nonces -- one nonce
// per claiming session, each constrained to follow its own claim (the
// only realistic ordering: a session posts its nonce after its own
// claim) -- and asserts every interleaving resolves to the
// lexicographically earliest claim-id. 6 items with 3 same-session
// ordering constraints leaves 6! / 2^3 = 90 valid interleavings; the
// #3266 audit measured 20 of 90 wrong on the pre-fix comparator.
function permutationsOf<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) {
    return [items.slice()];
  }
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutationsOf(rest)) {
      result.push([items[i], ...tail]);
    }
  }
  return result;
}

test('resolveActiveClaim resolves every valid interleaving of a same-second 3-way race to the lexicographically earliest claim-id (0/90 wrong winners)', () => {
  const SECOND = '2026-05-11T07:08:33Z';
  const sessions = ['a', 'b', 'c'] as const;
  const claimOf = (session: string) => `claim-${session.repeat(8)}`;
  type RaceItem = { kind: 'claim' | 'nonce'; session: string; body: string };
  const items: RaceItem[] = sessions.flatMap((session) => [
    {
      kind: 'claim' as const,
      session,
      body: `<!-- claimed-by: agent-${session} ${claimOf(session)} supersedes: none 2026-05-11T07:08:31Z branch: issue/1-task -->`,
    },
    {
      kind: 'nonce' as const,
      session,
      body: `<!-- activation-nonce: agent-${session} ${claimOf(session)} nonce-${session} 2026-05-11T07:08:32Z -->`,
    },
  ]);

  let interleavingCount = 0;
  let wrongWinnerCount = 0;
  for (const permutation of permutationsOf(items)) {
    const claimIndex = (session: string) =>
      permutation.findIndex(
        (it) => it.kind === 'claim' && it.session === session,
      );
    const nonceIndex = (session: string) =>
      permutation.findIndex(
        (it) => it.kind === 'nonce' && it.session === session,
      );
    const isValidInterleaving = sessions.every(
      (session) => claimIndex(session) < nonceIndex(session),
    );
    if (!isValidInterleaving) {
      continue;
    }
    interleavingCount += 1;

    const events = permutation.map((item) => ({
      body: item.body,
      createdAt: SECOND,
      author: { login: 'trusted-actor' },
      lastEditedAt: null,
    }));
    const active = resolveActiveClaim(events, () => true);
    if (active?.claimId !== claimOf('a')) {
      wrongWinnerCount += 1;
    }
  }

  assert.equal(interleavingCount, 90);
  assert.equal(wrongWinnerCount, 0);
});

// kurone-kito/idd-skill#3266: `orderClaimEvents` and the comparators it
// uses must be deterministic and, individually, transitive -- the
// property the pre-#3266 single comparator lacked.
test('orderClaimEvents returns the identical order on repeated calls over generated mixed same-second event lists', () => {
  const SECOND = '2026-06-01T12:00:00Z';
  const claimA = `<!-- claimed-by: agent-a claim-aaaaaaaa supersedes: none ${SECOND} branch: issue/9-task -->`;
  const claimB = `<!-- claimed-by: agent-b claim-bbbbbbbb supersedes: none ${SECOND} branch: issue/9-task -->`;
  const release = `<!-- unclaimed-by: agent-z claim-zzzzzzzz ${SECOND} -->`;
  const plainComment = 'thanks for picking this up!';
  const baseItems = [
    { label: 'claimA', body: claimA },
    { label: 'claimB', body: claimB },
    { label: 'release', body: release },
    { label: 'plain', body: plainComment },
  ];

  for (const permutation of permutationsOf(baseItems)) {
    const events = permutation.map((item, index) => ({
      body: item.body,
      createdAt: SECOND,
      author: { login: 'trusted-actor' },
      id: index,
    }));

    const firstOrder = orderClaimEvents(events);
    const secondOrder = orderClaimEvents(events);
    assert.deepEqual(
      secondOrder,
      firstOrder,
      `orderClaimEvents must be deterministic for permutation ${permutation.map((it) => it.label).join(',')}`,
    );

    // Structural invariant this permutation lets us check directly: the
    // two same-second claim events must land in ascending claim-id order
    // (claimA before claimB) in the output, while `release` and `plain`
    // -- neither of which parses as a `claimed-by` marker -- must keep
    // exactly the relative order they had in THIS permutation's own
    // input (their "fetch order" within the second).
    const claimOrder = firstOrder
      .filter((event) => event.body === claimA || event.body === claimB)
      .map((event) => (event.body === claimA ? 'claimA' : 'claimB'));
    assert.deepEqual(claimOrder, ['claimA', 'claimB']);

    const inputNonClaimOrder = permutation
      .filter((item) => item.label === 'release' || item.label === 'plain')
      .map((item) => item.label);
    const outputNonClaimOrder = firstOrder
      .filter((event) => event.body === release || event.body === plainComment)
      .map((event) => (event.body === release ? 'release' : 'plain'));
    assert.deepEqual(outputNonClaimOrder, inputNonClaimOrder);
  }
});

/** Checks that `compare` induces a transitive weak order over `items`: for
 * every triple, `compare(a,b) <= 0 && compare(b,c) <= 0` implies
 * `compare(a,c) <= 0`. */
function assertTransitiveForEveryTriple<T>(
  compare: (left: T, right: T) => number,
  items: readonly T[],
  label: string,
): void {
  for (const a of items) {
    for (const b of items) {
      for (const c of items) {
        if (compare(a, b) <= 0 && compare(b, c) <= 0) {
          assert.ok(
            compare(a, c) <= 0,
            `${label} is not transitive for (${JSON.stringify(a)}, ${JSON.stringify(b)}, ${JSON.stringify(c)})`,
          );
        }
      }
    }
  }
}

test('compareClaimEventOrder is transitive for every generated triple', () => {
  const items = [
    { second: 100, time: 100000, index: 0 },
    { second: 100, time: 100000, index: 1 },
    { second: 100, time: 100000, index: 2 },
    { second: 100, time: 100500, index: 0 },
    { second: 100, time: 100999, index: 3 },
    { second: 101, time: 101000, index: 0 },
    { second: 99, time: 99000, index: 5 },
    { second: null, time: null, index: 0 },
    { second: null, time: null, index: 1 },
    { second: null, time: null, index: 2 },
  ];
  assertTransitiveForEveryTriple(
    compareClaimEventOrder,
    items,
    'compareClaimEventOrder',
  );
});

test('compareClaimIds is transitive for every generated triple', () => {
  const items = [
    'claim-aaaaaaaa',
    'claim-bbbbbbbb',
    'claim-zzzzzzzz',
    'claim-aaaaaaaa',
    'a',
    'aa',
    'ab',
    'b',
    'AAA',
    'aaa',
    '',
  ];
  assertTransitiveForEveryTriple(compareClaimIds, items, 'compareClaimIds');
});

// --- #3246: classifyCommentEditState / isTrustEvidenceComment --------------

test('classifyCommentEditState: explicit null lastEditedAt is unedited', () => {
  assert.equal(classifyCommentEditState({ lastEditedAt: null }), 'unedited');
});

test('classifyCommentEditState: a parseable timestamp is edited', () => {
  assert.equal(
    classifyCommentEditState({ lastEditedAt: '2026-05-17T00:10:00Z' }),
    'edited',
  );
});

test('classifyCommentEditState: an absent lastEditedAt is unknown', () => {
  assert.equal(classifyCommentEditState({}), 'unknown');
});

test('classifyCommentEditState: an empty-string lastEditedAt is unknown, not coerced to edited or unedited', () => {
  assert.equal(classifyCommentEditState({ lastEditedAt: '' }), 'unknown');
});

test('classifyCommentEditState: an unparseable lastEditedAt is unknown', () => {
  assert.equal(
    classifyCommentEditState({ lastEditedAt: 'not-a-date' }),
    'unknown',
  );
});

test('classifyCommentEditState: falls back to the snake_case last_edited_at when lastEditedAt is absent', () => {
  assert.equal(classifyCommentEditState({ last_edited_at: null }), 'unedited');
  assert.equal(
    classifyCommentEditState({ last_edited_at: '2026-05-17T00:10:00Z' }),
    'edited',
  );
});

test('classifyCommentEditState: lastEditedAt wins over last_edited_at when both are present', () => {
  assert.equal(
    classifyCommentEditState({
      lastEditedAt: null,
      last_edited_at: '2026-05-17T00:10:00Z',
    }),
    'unedited',
  );
});

test('classifyCommentEditState: never derives edit state from updatedAt/updated_at (kurone-kito/idd-skill#3173)', () => {
  // The minimizeComment shape: updatedAt moves, lastEditedAt stays null.
  assert.equal(
    classifyCommentEditState({
      lastEditedAt: null,
      updatedAt: '2026-05-17T05:00:00Z',
      createdAt: '2026-05-17T00:00:00Z',
    }),
    'unedited',
  );
});

test('classifyCommentEditState: a null/undefined comment is unknown', () => {
  assert.equal(classifyCommentEditState(null), 'unknown');
  assert.equal(classifyCommentEditState(undefined), 'unknown');
});

test('isTrustEvidenceComment: true only for a trusted author with an unedited comment', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      { author: { login: 'kurone-kito' }, lastEditedAt: null },
      isTrusted,
    ),
    true,
  );
});

test('isTrustEvidenceComment: normalizes a mixed-case author login before checking trust (C1 review)', () => {
  // isTrustedAuthor typically checks a lowercased trusted-login set --
  // an unnormalized mixed-case GitHub login must not silently read as
  // untrusted.
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      { author: { login: 'Kurone-Kito' }, lastEditedAt: null },
      isTrusted,
    ),
    true,
  );
  assert.equal(
    isTrustEvidenceComment(
      { author: { login: '  Kurone-Kito  ' }, lastEditedAt: null },
      isTrusted,
    ),
    true,
  );
});

test('isTrustEvidenceComment: false for a trusted author whose comment was edited', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      {
        author: { login: 'kurone-kito' },
        lastEditedAt: '2026-05-17T00:10:00Z',
      },
      isTrusted,
    ),
    false,
  );
});

test('isTrustEvidenceComment: false for an untrusted author even with an unedited comment', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      { author: { login: 'stranger' }, lastEditedAt: null },
      isTrusted,
    ),
    false,
  );
});

test('isTrustEvidenceComment: reads user.login when author.login is absent', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      { user: { login: 'kurone-kito' }, lastEditedAt: null },
      isTrusted,
    ),
    true,
  );
});

test('isTrustEvidenceComment: false for a null/undefined comment', () => {
  const isTrusted = () => true;
  assert.equal(isTrustEvidenceComment(null, isTrusted), false);
  assert.equal(isTrustEvidenceComment(undefined, isTrusted), false);
});

// kurone-kito/idd-skill#3246 (Copilot review, PR #3403, round 3): the
// nested author.login/user.login shapes above are the REST/GraphQL comment
// shapes; provider-port.mts's own ProviderComment (and its review-thread
// comment siblings) instead carry a flat `authorLogin` field. Before this
// fix, a genuine provider-port comment object supplied neither nested
// shape, so the computed login was always '' and this predicate failed
// closed even for a trusted, unedited marker -- exactly the failure mode
// this predicate exists to avoid for its sibling consumers (the
// claim-marker and review/merge-evidence/disposition tracks).
test('isTrustEvidenceComment: reads the flat authorLogin field when neither author.login nor user.login is present', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      { authorLogin: 'kurone-kito', lastEditedAt: null },
      isTrusted,
    ),
    true,
  );
});

test('isTrustEvidenceComment: prefers nested author.login over the flat authorLogin field when both are present', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      {
        author: { login: 'kurone-kito' },
        authorLogin: 'untrusted-actor',
        lastEditedAt: null,
      },
      isTrusted,
    ),
    true,
  );
});

function quietWindowDetail(
  secondaryQuietWindow: Record<string, unknown>,
): string | undefined {
  return computePreMergeReadinessBlockers({
    prHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    secondaryQuietWindow,
  }).find((blocker) => blocker.gate === 'secondary-quiet-window')?.detail;
}

test('#3485: secondary-quiet-window blocker names the settled buffer and the configured window when they differ', () => {
  const detail = quietWindowDetail({
    minutes: 5,
    configuredMinutes: 60,
    anchorAt: '2026-09-26T07:00:00Z',
    elapsedMinutes: 1,
    elapsed: false,
    remainingMinutes: 4,
    declined: false,
  });
  assert.equal(
    detail,
    'advisoryWait.secondaryQuietWindow (5 min settled-buffer of a 60 min configured window) has not elapsed since the last substantive activity at "2026-09-26T07:00:00Z" -- 4 minute(s) remaining',
  );
});

test('#3485: secondary-quiet-window blocker keeps the applied-minutes wording when configuredMinutes matches', () => {
  const detail = quietWindowDetail({
    minutes: 10,
    configuredMinutes: 10,
    anchorAt: '2026-09-26T07:00:00Z',
    elapsedMinutes: 1,
    elapsed: false,
    remainingMinutes: 9,
    declined: false,
  });
  assert.equal(
    detail,
    'advisoryWait.secondaryQuietWindow (10 min) has not elapsed since the last substantive activity at "2026-09-26T07:00:00Z" -- 9 minute(s) remaining',
  );
});

test('computePreMergeReadinessBlockers: scope-overrun detail names the field that is absent', () => {
  const scopeOverrunDetail = (scopeOverrun: Record<string, unknown>) =>
    computePreMergeReadinessBlockers({
      prHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      claim: { scopeOverrun },
    }).find((blocker) => blocker.gate === 'scope-overrun')?.detail;

  // An absent reason reads "missing reason"; the status keeps its own fallback.
  assert.equal(
    scopeOverrunDetail({ status: 'invalid' }),
    'scope overrun invalid: missing reason',
  );
  assert.equal(
    scopeOverrunDetail({ reason: 'no-record' }),
    'scope overrun unavailable: no-record',
  );
  assert.equal(
    scopeOverrunDetail({}),
    'scope overrun unavailable: missing reason',
  );
  assert.equal(
    scopeOverrunDetail({
      status: 'invalid',
      reason: 'record-conflict',
      recordedHeadSha: 'a'.repeat(40),
      recordedFiles: ['src/declared.mts'],
      liveFiles: ['src/also-changed.mts', 'src/declared.mts'],
    }),
    'scope overrun invalid: record-conflict; recorded=["src/declared.mts"]; live=["src/also-changed.mts","src/declared.mts"]',
  );
});

test('isTrustEvidenceComment: normalizes a mixed-case flat authorLogin field before checking trust', () => {
  const isTrusted = (login: string) => login === 'kurone-kito';
  assert.equal(
    isTrustEvidenceComment(
      { authorLogin: 'Kurone-Kito', lastEditedAt: null },
      isTrusted,
    ),
    true,
  );
});

// #3249: reject edited review, evidence, and disposition markers. Each
// family below proves (a) an edited trusted marker no longer satisfies the
// reader, (b) an edit-state-unresolved (`unknown`, missing `lastEditedAt`)
// trusted marker doesn't either -- distinct from `unedited` -- and (c) the
// minimized shape (`lastEditedAt: null`, `updatedAt` later than `createdAt`)
// is still honored.

test('resolveLatestReviewWatermark preserves an optional base ref and six-field compatibility', () => {
  const sha = 'a'.repeat(40);
  const body = (baseRef?: string) =>
    `<!-- review-watermark: claude-x claim-base ${sha} none 0 none${baseRef === undefined ? '' : ` ${baseRef}`} -->\n\n` +
    '_claude-x: review triage snapshot — IDD automation marker. Do not edit._';
  const comment = (watermarkBody: string) => ({
    author: { login: 'claude-x' },
    body: watermarkBody,
    createdAt: '2026-05-10T00:00:00Z',
    updatedAt: '2026-05-10T00:00:00Z',
    lastEditedAt: null,
  });
  const options = {
    expectedClaimId: 'claim-base',
    isTrustedAuthor: () => true,
  };

  const sixField = resolveLatestReviewWatermark([comment(body())], options);
  assert.equal(sixField?.baseRef, null);

  const sevenField = resolveLatestReviewWatermark(
    [comment(body('Release/Stable'))],
    options,
  );
  assert.equal(sevenField?.baseRef, 'Release/Stable');
});

test('resolveLatestReviewWatermark: rejects an edited or edit-state-unresolved trusted watermark, honors the minimized shape', () => {
  const isTrustedAuthor = () => true;
  const watermarkBody = (claimId: string) =>
    [
      `<!-- review-watermark: claude-x ${claimId} ${'a'.repeat(
        40,
      )} none 0 none -->`,
      '',
      '_claude-x: review triage snapshot — IDD automation marker. Do not edit._',
    ].join('\n');

  // (a) edited
  assert.equal(
    resolveLatestReviewWatermark(
      [
        {
          author: { login: 'claude-x' },
          body: watermarkBody('claim-edited'),
          createdAt: '2026-05-10T00:00:00Z',
          updatedAt: '2026-05-10T01:00:00Z',
          lastEditedAt: '2026-05-10T01:00:00Z',
        },
      ],
      { expectedClaimId: 'claim-edited', isTrustedAuthor },
    ),
    null,
  );

  // (b) unknown (no lastEditedAt at all)
  assert.equal(
    resolveLatestReviewWatermark(
      [
        {
          author: { login: 'claude-x' },
          body: watermarkBody('claim-unknown'),
          createdAt: '2026-05-10T00:00:00Z',
        },
      ],
      { expectedClaimId: 'claim-unknown', isTrustedAuthor },
    ),
    null,
  );

  // (c) minimized shape (lastEditedAt: null, updatedAt later than createdAt)
  const minimized = resolveLatestReviewWatermark(
    [
      {
        author: { login: 'claude-x' },
        body: watermarkBody('claim-minimized'),
        createdAt: '2026-05-10T00:00:00Z',
        updatedAt: '2026-05-10T02:00:00Z',
        lastEditedAt: null,
      },
    ],
    { expectedClaimId: 'claim-minimized', isTrustedAuthor },
  );
  assert.ok(minimized, 'the minimized-shape watermark must still parse');
});

test('detectMalformedReviewWatermarkComments: an edited or edit-state-unresolved malformed-shaped comment no longer counts as evidence', () => {
  const gluedNoteBody = [
    `<!-- review-watermark: claude-x claim-1 ${'a'.repeat(40)} none 0 none -->`,
    '_IDD note glued directly to the leading underscore, no space before it_',
  ].join('\n');

  // (a) edited
  assert.equal(
    detectMalformedReviewWatermarkComments(
      [
        {
          author: { login: 'claude-x' },
          body: gluedNoteBody,
          createdAt: '2026-05-10T00:00:00Z',
          lastEditedAt: '2026-05-10T01:00:00Z',
        },
      ],
      { isTrustedAuthor: () => true },
    ),
    false,
  );

  // (b) unknown
  assert.equal(
    detectMalformedReviewWatermarkComments(
      [
        {
          author: { login: 'claude-x' },
          body: gluedNoteBody,
          createdAt: '2026-05-10T00:00:00Z',
        },
      ],
      { isTrustedAuthor: () => true },
    ),
    false,
  );

  // (c) minimized shape
  assert.equal(
    detectMalformedReviewWatermarkComments(
      [
        {
          author: { login: 'claude-x' },
          body: gluedNoteBody,
          createdAt: '2026-05-10T00:00:00Z',
          updatedAt: '2026-05-10T02:00:00Z',
          lastEditedAt: null,
        },
      ],
      { isTrustedAuthor: () => true },
    ),
    true,
  );
});

test('detectMalformedReviewWatermarkComments distinguishes an invalid seventh token from eight fields', () => {
  const sha = 'a'.repeat(40);
  const createdAt = '2026-05-10T00:00:00Z';
  const comment = (body: string, author = 'trusted') => ({
    author: { login: author },
    body,
    createdAt,
    updatedAt: createdAt,
    lastEditedAt: null,
  });
  const isTrustedAuthor = (login: string) => login === 'trusted';

  for (const invalidBaseRef of ['main<ref', 'main>ref']) {
    const body =
      `<!-- review-watermark: agent claim-invalid ${sha} none 0 none ${invalidBaseRef} -->\n\n` +
      '_agent: review triage snapshot — IDD automation marker. Do not edit._';
    assert.equal(parseReviewWatermarkComment(body, createdAt), null);
    assert.equal(operationalMarkerPrefix(body), '<!-- review-watermark:');
    assert.equal(detectMalformedOperationalMarker(body), null);
    assert.equal(
      detectMalformedReviewWatermarkComments([comment(body)], {
        expectedClaimId: 'claim-invalid',
        isTrustedAuthor,
      }),
      true,
    );
    assert.equal(
      detectMalformedReviewWatermarkComments([comment(body, 'untrusted')], {
        expectedClaimId: 'claim-invalid',
        isTrustedAuthor,
      }),
      false,
    );
    assert.equal(
      detectMalformedReviewWatermarkComments(
        [{ ...comment(body), lastEditedAt: '2026-05-10T01:00:00Z' }],
        { expectedClaimId: 'claim-invalid', isTrustedAuthor },
      ),
      false,
    );
    assert.equal(
      detectMalformedReviewWatermarkComments([comment(body)], {
        expectedClaimId: 'other-claim',
        isTrustedAuthor,
      }),
      false,
    );
  }

  const eightFields =
    `<!-- review-watermark: agent claim-eight ${sha} none 0 none main extra -->\n\n` +
    '_agent: review triage snapshot — IDD automation marker. Do not edit._';
  assert.equal(parseReviewWatermarkComment(eightFields, createdAt), null);
  assert.equal(operationalMarkerPrefix(eightFields), null);
  assert.equal(detectMalformedOperationalMarker(eightFields), null);
  assert.equal(
    detectMalformedReviewWatermarkComments([comment(eightFields)], {
      expectedClaimId: 'claim-eight',
      isTrustedAuthor,
    }),
    false,
  );
});

test('summarizeAdvisoryWaitMarkers: an edited or edit-state-unresolved trusted marker no longer satisfies the gate, minimized shape still honored', () => {
  const headSha = 'b'.repeat(40);
  const markerBody = `advisory-wait: kurone-kito ${headSha} 2026-05-12T00:00:00Z`;

  // (a) edited
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: markerBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:00:00Z',
          lastEditedAt: '2026-05-12T01:00:00Z',
        },
      ],
      headSha,
      ['kurone-kito'],
    ).sameHeadMarkerPresent,
    false,
  );
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: markerBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:00:00Z',
          lastEditedAt: '2026-05-12T01:00:00Z',
        },
      ],
      headSha,
      ['kurone-kito'],
    ).requestMarkerCount,
    1,
  );
  // (b) unknown
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: markerBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:00:00Z',
        },
      ],
      headSha,
      ['kurone-kito'],
    ).sameHeadMarkerPresent,
    false,
  );
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: markerBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:00:00Z',
        },
      ],
      headSha,
      ['kurone-kito'],
    ).requestMarkerCount,
    1,
  );

  // (c) minimized shape
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: markerBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
          lastEditedAt: null,
        },
      ],
      headSha,
      ['kurone-kito'],
    ).sameHeadMarkerPresent,
    true,
  );
  assert.equal(
    summarizeAdvisoryWaitMarkers(
      [
        {
          body: markerBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:00:00Z',
          updatedAt: '2026-05-12T02:00:00Z',
          lastEditedAt: null,
        },
      ],
      headSha,
      ['kurone-kito'],
    ).requestMarkerCount,
    1,
  );
});

test('hasTrustedReviewAckAfter: an edited or edit-state-unresolved trusted review-ack no longer satisfies, minimized shape still honored', () => {
  const commitSha = 'c'.repeat(40);
  const reviewSubmittedAt = '2026-05-12T00:00:00Z';
  const ackBody = `review-ack: agent-x ${commitSha} 2026-05-12T00:30:00Z`;

  // (a) edited
  assert.equal(
    hasTrustedReviewAckAfter(
      [
        {
          body: ackBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:30:00Z',
          lastEditedAt: '2026-05-12T00:45:00Z',
        },
      ],
      ['kurone-kito'],
      reviewSubmittedAt,
      commitSha,
    ),
    false,
  );

  // (b) unknown
  assert.equal(
    hasTrustedReviewAckAfter(
      [
        {
          body: ackBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:30:00Z',
        },
      ],
      ['kurone-kito'],
      reviewSubmittedAt,
      commitSha,
    ),
    false,
  );

  // (c) minimized shape
  assert.equal(
    hasTrustedReviewAckAfter(
      [
        {
          body: ackBody,
          author: { login: 'kurone-kito' },
          createdAt: '2026-05-12T00:30:00Z',
          updatedAt: '2026-05-12T01:00:00Z',
          lastEditedAt: null,
        },
      ],
      ['kurone-kito'],
      reviewSubmittedAt,
      commitSha,
    ),
    true,
  );
});

test('hasFreshDisposition: an edited or edit-state-unresolved disposition reply no longer counts, and advances freshness like ordinary feedback', () => {
  const editedThread = {
    id: 'T-edited',
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          body: 'please fix',
          createdAt: '2026-05-12T00:00:00Z',
        },
        {
          author: { login: 'idd-bot' },
          body: '**Accepted** — done',
          createdAt: '2026-05-12T00:01:00Z',
          lastEditedAt: '2026-05-12T00:02:00Z',
        },
      ],
    },
  };
  assert.equal(hasFreshDisposition(editedThread), false);

  const unknownThread = {
    id: 'T-unknown',
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          body: 'please fix',
          createdAt: '2026-05-12T00:00:00Z',
        },
        {
          author: { login: 'idd-bot' },
          body: '**Accepted** — done',
          createdAt: '2026-05-12T00:01:00Z',
        },
      ],
    },
  };
  assert.equal(hasFreshDisposition(unknownThread), false);

  const minimizedThread = {
    id: 'T-minimized',
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          author: { login: 'reviewer-a' },
          body: 'please fix',
          createdAt: '2026-05-12T00:00:00Z',
        },
        {
          author: { login: 'idd-bot' },
          body: '**Accepted** — done',
          lastEditedAt: null,
          createdAt: '2026-05-12T00:01:00Z',
          updatedAt: '2026-05-12T00:03:00Z',
        },
      ],
    },
  };
  assert.equal(hasFreshDisposition(minimizedThread), true);
});

// kurone-kito/idd-skill#3856: `explainFreshDisposition` names why an IDD
// disposition is or is not fresh. Its `fresh` field must be the boolean
// `hasFreshDisposition` returns for the same input.
type ExplainedThread = Parameters<typeof explainFreshDisposition>[0];
function explainedThread(nodes: Record<string, unknown>[]): ExplainedThread {
  return {
    id: 'T-explain',
    isResolved: false,
    comments: { pageInfo: { hasNextPage: false }, nodes },
  } as ExplainedThread;
}
const explainRequest = {
  author: { login: 'reviewer-a' },
  body: 'please fix',
  createdAt: '2026-05-12T00:00:00Z',
  lastEditedAt: null,
};
const explainDisposition = (overrides: Record<string, unknown> = {}) => ({
  author: { login: 'idd-bot' },
  body: '**Accepted** — done',
  createdAt: '2026-05-12T00:01:00Z',
  lastEditedAt: null,
  ...overrides,
});
const explainReply = (overrides: Record<string, unknown> = {}) => ({
  author: { login: 'reviewer-a' },
  body: 'still broken',
  createdAt: '2026-05-12T00:02:00Z',
  lastEditedAt: null,
  ...overrides,
});

test('explainFreshDisposition names the cause of every freshness outcome', () => {
  const cases: {
    name: string;
    nodes: Record<string, unknown>[];
    cause: string;
    fresh: boolean;
  }[] = [
    {
      name: 'an unedited disposition with no later feedback is fresh',
      nodes: [explainRequest, explainDisposition()],
      cause: 'fresh',
      fresh: true,
    },
    {
      name: 'no IDD disposition at all',
      nodes: [explainRequest],
      cause: 'no-disposition',
      fresh: false,
    },
    {
      name: 'an edited IDD disposition with no unedited one',
      nodes: [
        explainRequest,
        explainDisposition({ lastEditedAt: '2026-05-12T00:02:00Z' }),
      ],
      cause: 'disposition-edited',
      fresh: false,
    },
    {
      name: 'an IDD disposition whose edit state is unknown',
      nodes: [
        explainRequest,
        {
          author: { login: 'idd-bot' },
          body: '**Accepted** — done',
          createdAt: '2026-05-12T00:01:00Z',
        },
      ],
      cause: 'disposition-edited',
      fresh: false,
    },
    {
      name: 'an unedited IDD disposition with no readable time',
      nodes: [explainRequest, explainDisposition({ createdAt: undefined })],
      cause: 'disposition-time-unreadable',
      fresh: false,
    },
    {
      name: 'a later reply supersedes the disposition',
      nodes: [explainRequest, explainDisposition(), explainReply()],
      cause: 'superseded-by-reply',
      fresh: false,
    },
    {
      name: 'a reply in the same second as the disposition supersedes it',
      nodes: [
        explainRequest,
        explainDisposition(),
        explainReply({ createdAt: '2026-05-12T00:01:00Z' }),
      ],
      cause: 'superseded-by-reply',
      fresh: false,
    },
    {
      name: 'an earlier comment edited after the disposition supersedes it',
      nodes: [
        explainRequest,
        explainDisposition(),
        {
          ...explainRequest,
          createdAt: '2026-05-12T00:00:00Z',
          lastEditedAt: '2026-05-12T00:05:00Z',
          updatedAt: '2026-05-12T00:05:00Z',
        },
      ],
      cause: 'superseded-by-edit',
      fresh: false,
    },
    {
      name: 'a reply and an edit both after the disposition: the reply wins',
      nodes: [
        {
          ...explainRequest,
          lastEditedAt: '2026-05-12T00:05:00Z',
          updatedAt: '2026-05-12T00:05:00Z',
        },
        explainDisposition(),
        explainReply(),
      ],
      cause: 'superseded-by-reply',
      fresh: false,
    },
    {
      name: 'an edited disposition-shaped comment after an unedited disposition',
      nodes: [
        explainRequest,
        explainDisposition(),
        explainDisposition({
          createdAt: '2026-05-12T00:03:00Z',
          lastEditedAt: '2026-05-12T00:04:00Z',
        }),
      ],
      cause: 'superseded-by-reply',
      fresh: false,
    },
  ];

  for (const testCase of cases) {
    const thread = explainedThread(testCase.nodes);
    const explained = explainFreshDisposition(thread);
    assert.equal(explained.fresh, testCase.fresh, testCase.name);
    assert.equal(explained.cause, testCase.cause, testCase.name);
    assert.equal(hasFreshDisposition(thread), testCase.fresh, testCase.name);
  }
});

test('explainFreshDisposition ignores an edited disposition-shaped comment from a non-IDD author', () => {
  const thread = explainedThread([
    explainRequest,
    {
      author: { login: 'reviewer-b' },
      body: '**Accepted** — done',
      createdAt: '2026-05-12T00:01:00Z',
      lastEditedAt: '2026-05-12T00:02:00Z',
    },
  ]);
  const options = {
    isDispositionAuthor: (login: string) => login === 'idd-bot',
  };

  assert.deepEqual(explainFreshDisposition(thread, options), {
    fresh: false,
    cause: 'no-disposition',
  });
  assert.equal(hasFreshDisposition(thread, options), false);
});

test('explainFreshDisposition classifies a reply with no creation time by its edit state (#3856)', () => {
  const disposition = explainDisposition();
  const request = explainRequest;
  // No `createdAt`: an unedited reply is dated by its updatedAt, which is
  // after the disposition, so it supersedes the disposition as a reply.
  const uneditedReply = explainedThread([
    request,
    disposition,
    {
      author: { login: 'reviewer-a' },
      body: 'still broken',
      updatedAt: '2026-05-12T00:02:00Z',
      lastEditedAt: null,
    },
  ]);
  assert.deepEqual(explainFreshDisposition(uneditedReply), {
    fresh: false,
    cause: 'superseded-by-reply',
  });

  // The same comment after an edit is an edit, not a reply.
  const editedReply = explainedThread([
    request,
    disposition,
    {
      author: { login: 'reviewer-a' },
      body: 'still broken',
      updatedAt: '2026-05-12T00:03:00Z',
      lastEditedAt: '2026-05-12T00:03:00Z',
    },
  ]);
  assert.deepEqual(explainFreshDisposition(editedReply), {
    fresh: false,
    cause: 'superseded-by-edit',
  });
});

test('explainFreshDisposition agrees with the three existing hasFreshDisposition fixtures (#3856)', () => {
  // The same three threads `hasFreshDisposition` is asserted against above.
  // Each expected boolean and cause is stated here, not derived from
  // `hasFreshDisposition`, so the explainer is checked against the original
  // expectations.
  const editedThread = explainedThread([
    {
      author: { login: 'reviewer-a' },
      body: 'please fix',
      createdAt: '2026-05-12T00:00:00Z',
    },
    {
      author: { login: 'idd-bot' },
      body: '**Accepted** — done',
      createdAt: '2026-05-12T00:01:00Z',
      lastEditedAt: '2026-05-12T00:02:00Z',
    },
  ]);
  const unknownThread = explainedThread([
    {
      author: { login: 'reviewer-a' },
      body: 'please fix',
      createdAt: '2026-05-12T00:00:00Z',
    },
    {
      author: { login: 'idd-bot' },
      body: '**Accepted** — done',
      createdAt: '2026-05-12T00:01:00Z',
    },
  ]);
  const minimizedThread = explainedThread([
    {
      author: { login: 'reviewer-a' },
      body: 'please fix',
      createdAt: '2026-05-12T00:00:00Z',
    },
    {
      author: { login: 'idd-bot' },
      body: '**Accepted** — done',
      lastEditedAt: null,
      createdAt: '2026-05-12T00:01:00Z',
      updatedAt: '2026-05-12T00:03:00Z',
    },
  ]);

  assert.deepEqual(explainFreshDisposition(editedThread), {
    fresh: false,
    cause: 'disposition-edited',
  });
  assert.deepEqual(explainFreshDisposition(unknownThread), {
    fresh: false,
    cause: 'disposition-edited',
  });
  assert.deepEqual(explainFreshDisposition(minimizedThread), {
    fresh: true,
    cause: 'fresh',
  });
});

// kurone-kito/idd-skill#4306: a reply that leaves a decision open does not
// settle its thread. The pending-decision marker is the existing
// `**Awaiting maintainer decision**` prefix, read at the start of any line
// outside a Markdown code region. Observed 2026-10-14 on PR #4271 (issue
// #4244): a stamped `**Accepted**` reply left a forged-receipt question open
// and the advisory gate counted the thread as settled.
test('hasPendingDecisionMarker reads the marker at a top-level line start outside code (#4306)', () => {
  const pending = [
    '**Awaiting maintainer decision** — needs the provenance call.',
    '**awaiting maintainer decision** — case does not matter',
    '**Accepted** (defect part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the provenance question is open.',
    '**Accepted** — fixed in abc1234.\r\n\r\n**Awaiting maintainer decision** — CRLF bodies read the same',
    // A marker on the next plain line is still the author's own line.
    '**Accepted** — fixed in abc1234.\n**Awaiting maintainer decision** — no blank line needed',
    // A blank line ends a quote or a list item, so the marker is top-level again.
    '> quoted text\n\n**Awaiting maintainer decision** — after the quote',
    '- item\n\n**Awaiting maintainer decision** — after the list',
    '1. item\n\n**Awaiting maintainer decision** — after the list',
    // A closed fence is not a paragraph, so nothing is lazy after it.
    '> ```\n> code\n> ```\n**Awaiting maintainer decision** — after the quoted fence',
    // An empty quote line ends the quote's paragraph, so nothing is lazy after it.
    '> quoted text\n>\n**Awaiting maintainer decision** — after an empty quote line',
    // A heading, a thematic break, or an HTML block interrupts the paragraph
    // with no blank line, so the marker after it is top-level again.
    '> quoted\n# heading\n**Awaiting maintainer decision** — after a heading',
    '- item\n## heading\n**Awaiting maintainer decision** — after a heading',
    '> quoted\n---\n**Awaiting maintainer decision** — after a thematic break',
    '- item\n* * *\n**Awaiting maintainer decision** — after a spaced break',
    // An HTML block runs to the next blank line, so a marker meant to count
    // after a `<div>` block follows a blank line (#4332).
    '- item\n<div>\n\n**Awaiting maintainer decision** — after an HTML block',
    '- item\n<div>\n</div>\n\n**Awaiting maintainer decision** — after a closed div block',
    // A one-line comment ends on its own line, so the marker after it is visible.
    '- item\n<!-- one-line comment -->\n**Awaiting maintainer decision** — after a comment',
    // A closed multi-line comment hides only its own text (#4332).
    '**Accepted** — fixed.\n\n<!--\nnote\n-->\n\n**Awaiting maintainer decision** — after a closed comment',
    // The review-reply stamp is a comment after a visible marker, not a mask over it.
    '**Accepted** (part).\n\n**Awaiting maintainer decision** — open.\n\n<!-- idd-skill-review-reply -->',
    '**Accepted** (part).\n\n**Awaiting maintainer decision** — open. <!-- inline note -->',
  ];
  for (const body of pending) {
    assert.equal(hasPendingDecisionMarker(body), true, body);
  }
  const settled = [
    '',
    '**Accepted** — fixed in abc1234.',
    '**Accepted** — the earlier **Awaiting maintainer decision** hold is gone.',
    '**Accepted** — a quote of `**Awaiting maintainer decision**` in a code span.',
    '**Accepted** — fixed.\n\n```\n**Awaiting maintainer decision** — quoted in a fence\n```',
    '**Accepted** — fixed.\n\n> **Awaiting maintainer decision** — quoted in a block quote',
    '**Accepted** — fixed.\n\n    **Awaiting maintainer decision** — an indented code block',
    '**Accepted** — fixed.\n\n- **Awaiting maintainer decision** — a list item is not a line start',
    // An indented line may sit inside a list item, so only column 0 counts.
    '**Accepted** — fixed.\n\n   **Awaiting maintainer decision** — indented',
    // Lazy continuation: the marker line is part of the quote's or item's paragraph.
    '> quoted text\n**Awaiting maintainer decision** — lazy quote line',
    '> quoted\nmore lazy text\n**Awaiting maintainer decision** — a chain of lazy lines',
    '- item\n**Awaiting maintainer decision** — lazy list line',
    '* item\n**Awaiting maintainer decision** — lazy list line',
    '+ item\n**Awaiting maintainer decision** — lazy list line',
    '1. item\n**Awaiting maintainer decision** — lazy ordered line',
    '1) item\n**Awaiting maintainer decision** — lazy ordered line',
    // A heading marker inside the quote is still quote content.
    '> # heading\n**Awaiting maintainer decision** — lazy line after a quoted heading',
    // Hidden text is not a visible hold: an HTML comment or block masks it (#4332).
    '**Accepted** — fixed.\n\n<!--\n**Awaiting maintainer decision** — in a multi-line comment\n-->',
    '**Accepted** — fixed.\n\n<!-- **Awaiting maintainer decision** — in a one-line comment -->',
    '**Accepted** — fixed.\n\n<div>\n**Awaiting maintainer decision** — in a multi-line div block\n</div>',
    '**Accepted** — fixed.\n<div>\n**Awaiting maintainer decision** — in a div block with no blank line before it\n</div>',
    '- item\n<div>\n**Awaiting maintainer decision** — in a div block after a list item',
  ];
  for (const body of settled) {
    assert.equal(hasPendingDecisionMarker(body), false, body);
  }
  assert.equal(hasPendingDecisionMarker(null), false);
  assert.equal(hasPendingDecisionMarker(undefined), false);
});

test('isSettledDispositionComment excludes a disposition that carries the pending marker (#4306)', () => {
  assert.equal(
    isSettledDispositionComment({ body: '**Accepted** — fixed in abc1234' }),
    true,
  );
  assert.equal(
    isSettledDispositionComment({
      body: '**Rejected** — see `src/a.mts:3`, not applicable',
    }),
    true,
  );
  assert.equal(
    isSettledDispositionComment({
      body: '**Accepted** (part)\n\n**Awaiting maintainer decision** — open',
    }),
    false,
  );
  // Text hidden in an HTML comment or block is not a hold, so the reply is
  // credited (#4332).
  for (const hidden of [
    '**Accepted** — fixed in abc1234\n\n<!--\n**Awaiting maintainer decision** — open\n-->',
    '**Accepted** — fixed in abc1234\n\n<div>\n**Awaiting maintainer decision** — open\n</div>',
  ]) {
    assert.equal(isSettledDispositionComment({ body: hidden }), true, hidden);
  }
  // The plain hold was never a disposition, and still is not.
  assert.equal(
    isSettledDispositionComment({
      body: '**Awaiting maintainer decision** — open',
    }),
    false,
  );
  assert.equal(isDispositionComment({ body: '**Accepted** (part)' }), true);
});

const pendingRequest = {
  author: { login: 'reviewer-a' },
  body: 'please fix',
  createdAt: '2026-05-12T00:00:00Z',
  lastEditedAt: null,
};
const pendingReply = (overrides: Record<string, unknown> = {}) => ({
  author: { login: 'idd-bot' },
  body: '**Accepted** (defect part), fixed in abc1234.\n\n**Awaiting maintainer decision** — the provenance question is open.\n\n<!-- idd-skill-review-reply -->',
  createdAt: '2026-05-12T00:10:00Z',
  lastEditedAt: null,
  ...overrides,
});
const pendingOptions = {
  isDispositionAuthor: (login: string) => login === 'idd-bot',
};

test('a pending-decision reply is not a fresh disposition and reads as a pending decision (#4306)', () => {
  const cases: {
    name: string;
    nodes: Record<string, unknown>[];
    fresh: boolean;
    pending: boolean;
  }[] = [
    {
      name: 'a stamped Accepted reply with a pending paragraph',
      nodes: [pendingRequest, pendingReply()],
      fresh: false,
      pending: true,
    },
    {
      name: 'the plain hold',
      nodes: [
        pendingRequest,
        pendingReply({ body: '**Awaiting maintainer decision** — open' }),
      ],
      fresh: false,
      pending: true,
    },
    {
      name: 'an edited pending reply stays pending',
      nodes: [
        pendingRequest,
        pendingReply({ lastEditedAt: '2026-05-12T00:20:00Z' }),
      ],
      fresh: false,
      pending: true,
    },
    {
      name: 'a settled Accepted posted after the pending reply ends it',
      nodes: [
        pendingRequest,
        pendingReply(),
        pendingReply({
          body: '**Accepted** — the maintainer chose option (a): fixed in def5678',
          createdAt: '2026-05-12T00:30:00Z',
        }),
      ],
      fresh: true,
      pending: false,
    },
    {
      name: 'a pending reply posted after a settled Accepted reopens it',
      nodes: [
        pendingRequest,
        pendingReply({
          body: '**Accepted** — fixed in abc1234',
          createdAt: '2026-05-12T00:05:00Z',
        }),
        pendingReply({ createdAt: '2026-05-12T00:10:00Z' }),
      ],
      fresh: false,
      pending: true,
    },
    {
      name: 'a pending marker from an author who is not an IDD disposition author',
      nodes: [
        pendingRequest,
        pendingReply({ author: { login: 'reviewer-a' } }),
      ],
      fresh: false,
      pending: false,
    },
    {
      name: 'an Accepted reply that only quotes the marker in a code span',
      nodes: [
        pendingRequest,
        pendingReply({
          body: '**Accepted** — dropped the `**Awaiting maintainer decision**` hold: fixed in abc1234',
        }),
      ],
      fresh: true,
      pending: false,
    },
  ];
  for (const { name, nodes, fresh, pending } of cases) {
    const thread = explainedThread(nodes);
    assert.equal(hasFreshDisposition(thread, pendingOptions), fresh, name);
    assert.equal(
      hasPendingDecisionReply(thread, pendingOptions),
      pending,
      name,
    );
  }
});

test('a pending-decision reply keeps the freshness explanation shape and anchors no ack-only window (#4306)', () => {
  // The explanation keeps its closed set of causes for the table callers.
  assert.deepEqual(
    explainFreshDisposition(
      explainedThread([pendingRequest, pendingReply()]),
      pendingOptions,
    ),
    { fresh: false, cause: 'no-disposition' },
  );
  // A resolved thread whose only reply is pending has no disposition to anchor
  // the courtesy-ack carve-out, so a later advisory-bot ack cannot clear it.
  const resolved = {
    id: 'T-pending-ack',
    isResolved: true,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { ...pendingRequest, author: { login: 'coderabbitai[bot]' } },
        pendingReply(),
        {
          author: { login: 'coderabbitai[bot]' },
          body: 'Thanks for the reply, noted.',
          createdAt: '2026-05-12T00:20:00Z',
          lastEditedAt: null,
        },
      ],
    },
  } as ExplainedThread;
  assert.deepEqual(
    classifyThreadAckOnlyPostDisposition(resolved, {
      iddAgentLogins: ['idd-bot'],
      advisoryBotLogins: ['coderabbitai[bot]'],
    }),
    { ackOnlyPostDisposition: false, inPlaceEditOnly: false },
  );
});

// kurone-kito/idd-skill#3248: an edited trusted activation-nonce marker
// must never be considered by the activation-nonce-winner check --
// dropped the same way an edited claimed-by/unclaimed-by is dropped from
// claim resolution.
test('summarizeClaimValidation ignores an edited trusted activation-nonce when checking the activation-nonce winner', () => {
  const claimEvent = {
    author: { login: 'kurone-kito' },
    body: '<!-- claimed-by: agent-a claim-1 supersedes: none 2026-05-10T00:00:00Z branch: issue/1-fix -->\n\n_agent-a: issue claim - IDD automation marker. Do not edit._',
    createdAt: '2026-05-10T00:00:00Z',
    lastEditedAt: null,
  };
  const editedNonce = {
    author: { login: 'kurone-kito' },
    body: '<!-- activation-nonce: agent-a claim-1 nonce-edited 2026-05-10T00:01:00Z -->\n\n_agent-a: claim activation nonce - IDD automation marker. Do not edit._',
    createdAt: '2026-05-10T00:01:00Z',
    // Body-edited after posting: must not be considered by the winner
    // check, even though it is otherwise the only nonce posted.
    lastEditedAt: '2026-05-10T00:05:00Z',
  };
  const summary = summarizeClaimValidation([claimEvent, editedNonce], {
    trustedMarkerLogins: ['kurone-kito'],
    expectedClaimId: 'claim-1',
    expectedAgentId: 'agent-a',
    expectedNonce: 'nonce-a-local',
  });
  // The edited nonce is ignored, so there is no trusted nonce winner to
  // disagree with the locally-recorded nonce -- the claim still matches.
  assert.equal(summary.matchesExpectedClaim, true);
  assert.equal(summary.reason, 'match');
});

// kurone-kito/idd-skill#3248: an edited trusted forced-handoff marker must
// never be honored as a handoff -- the prior claim stays active exactly as
// if the handoff comment had never been posted.
test('resolveActiveClaimForWriteGate ignores an edited trusted forced-handoff marker', () => {
  const claimEvent = {
    author: { login: 'maintainer' },
    body: '<!-- claimed-by: agent-old claim-old supersedes: none 2026-05-10T00:00:00Z branch: issue/11-task -->\n\n_agent-old: issue claim - IDD automation marker. Do not edit._',
    createdAt: '2026-05-10T00:00:00Z',
    lastEditedAt: null,
  };
  const editedHandoff = {
    author: { login: 'maintainer' },
    body: '<!-- forced-handoff: {"oldAgentId":"agent-old","oldClaimId":"claim-old","newAgentId":"agent-new","newClaimId":"claim-new","branch":"issue/11-task","forcedBy":"maintainer","reason":"handoff","timestamp":"2026-05-12T10:01:00Z","contextScope":"issue-only"} -->\n\n_maintainer: forced handoff — IDD automation marker. Do not edit._',
    createdAt: '2026-05-12T10:01:00Z',
    // Body-edited after posting: must not be honored as a handoff.
    lastEditedAt: '2026-05-12T10:05:00Z',
  };
  const active = resolveActiveClaimForWriteGate([claimEvent, editedHandoff], {
    isTrustedAuthor: () => true,
    forcedHandoffEnabled: true,
    expectedLinkedPrs: null,
    isAuthorizedForcedHandoff: () => true,
    requireAuthorMatchesForcedBy: false,
    staleAgeMs: DEFAULT_STALE_AGE_MS,
  });
  assert.equal(active?.claimId, 'claim-old');
  assert.equal(active?.agentId, 'agent-old');
});

// --- #3670: the names behind a `some-failing` present-run conclusion ---------

function presentRun(name: string, state: string, coveredByWaiver = false) {
  return {
    name,
    state,
    completedAt: '2026-06-25T11:00:00Z',
    coveredByWaiver,
    type: 'check-run',
    workflowName: 'ci',
    workflowPath: `.github/workflows/${name}.yml`,
  };
}

test('listBlockingPresentRunNames is non-empty exactly when the present-run conclusion is some-failing, except for a still-running status context', () => {
  const scenarios: {
    label: string;
    checks: ReturnType<typeof presentRun>[];
    identityUnresolved?: string[];
    conclusion: string;
    names: string[];
    /** A still-running status context reads some-failing but is not named. */
    namesOmitStillRunning?: boolean;
  }[] = [
    { label: 'no runs', checks: [], conclusion: 'none', names: [] },
    {
      label: 'all passing',
      checks: [presentRun('a', 'SUCCESS'), presentRun('b', 'SKIPPED')],
      conclusion: 'all-passing',
      names: [],
    },
    {
      label: 'pending',
      checks: [presentRun('a', 'IN_PROGRESS'), presentRun('b', 'SUCCESS')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'cancelled only',
      checks: [presentRun('a', 'CANCELLED'), presentRun('b', 'SUCCESS')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'failed',
      checks: [presentRun('b', 'FAILURE'), presentRun('a', 'SUCCESS')],
      conclusion: 'some-failing',
      names: ['b'],
    },
    {
      label: 'failed beside a cancelled run',
      checks: [presentRun('a', 'CANCELLED'), presentRun('b', 'TIMED_OUT')],
      conclusion: 'some-failing',
      names: ['b'],
    },
    {
      label: 'unrecognized state beside a cancelled run',
      checks: [presentRun('a', 'CANCELLED'), presentRun('b', 'MYSTERY')],
      conclusion: 'some-failing',
      names: ['b'],
    },
    {
      label: 'an unrecognized state beside a failure is named too',
      checks: [presentRun('a', 'FAILURE'), presentRun('b', 'MYSTERY')],
      conclusion: 'some-failing',
      names: ['a', 'b'],
    },
    {
      label: 'failure, unrecognized, cancelled and passing runs together',
      checks: [
        presentRun('a', 'CANCELLED'),
        presentRun('b', 'MYSTERY'),
        presentRun('c', 'TIMED_OUT'),
        presentRun('d', 'SUCCESS'),
      ],
      conclusion: 'some-failing',
      names: ['b', 'c'],
    },
    {
      label: 'a superseded failure does not block, but a live failure does',
      checks: [
        {
          ...presentRun('a', 'FAILURE'),
          completedAt: '2026-06-25T10:00:00Z',
        },
        {
          ...presentRun('a', 'SUCCESS'),
          completedAt: '2026-06-25T11:00:00Z',
        },
        presentRun('b', 'MYSTERY'),
        presentRun('c', 'TIMED_OUT'),
      ],
      conclusion: 'some-failing',
      names: ['b', 'c'],
    },
    {
      label: 'failure, pending and unrecognized runs together',
      checks: [
        presentRun('a', 'FAILURE'),
        presentRun('b', 'QUEUED'),
        presentRun('c', 'MYSTERY'),
      ],
      conclusion: 'some-failing',
      names: ['a', 'c'],
    },
    {
      label: 'identity-unresolved name beside pending and unrecognized runs',
      checks: [
        presentRun('a', 'SUCCESS'),
        presentRun('b', 'IN_PROGRESS'),
        presentRun('c', 'MYSTERY'),
      ],
      identityUnresolved: ['a'],
      conclusion: 'some-failing',
      names: ['a', 'c'],
    },
    {
      label:
        'a still-running commit status reads some-failing but is not named',
      checks: [
        presentRun('a', 'PENDING'),
        presentRun('b', 'EXPECTED'),
        presentRun('c', 'REQUESTED'),
        presentRun('d', 'SUCCESS'),
      ],
      conclusion: 'some-failing',
      names: [],
      namesOmitStillRunning: true,
    },
    {
      label:
        'a still-running commit status beside a failure names only the failure',
      checks: [presentRun('a', 'PENDING'), presentRun('b', 'FAILURE')],
      conclusion: 'some-failing',
      names: ['b'],
    },
    {
      label: 'pending beside an unrecognized state names nothing',
      checks: [presentRun('a', 'QUEUED'), presentRun('b', 'MYSTERY')],
      conclusion: 'pending',
      names: [],
    },
    {
      label:
        'the same name failing in one workflow and unrecognized in another',
      checks: [
        presentRun('a', 'FAILURE'),
        {
          ...presentRun('a', 'MYSTERY'),
          workflowPath: '.github/workflows/other.yml',
        },
      ],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a waiver-covered failure',
      checks: [presentRun('a', 'FAILURE', true), presentRun('b', 'SUCCESS')],
      conclusion: 'all-passing',
      names: [],
    },
    {
      label: 'identity-unresolved name on a green run',
      checks: [presentRun('a', 'SUCCESS'), presentRun('b', 'SUCCESS')],
      identityUnresolved: ['a'],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'identity-unresolved name plus an independent failure',
      checks: [presentRun('a', 'SUCCESS'), presentRun('b', 'FAILURE')],
      identityUnresolved: ['a'],
      conclusion: 'some-failing',
      names: ['a', 'b'],
    },
    {
      label: 'identity-unresolved name that is not present',
      checks: [presentRun('b', 'SUCCESS')],
      identityUnresolved: ['a'],
      conclusion: 'all-passing',
      names: [],
    },
  ];
  for (const scenario of scenarios) {
    const unresolved = new Set(scenario.identityUnresolved ?? []);
    const conclusion = resolvePresentRunConclusion(scenario.checks, unresolved);
    const names = listBlockingPresentRunNames(scenario.checks, unresolved);
    assert.equal(conclusion, scenario.conclusion, scenario.label);
    assert.deepEqual(names, scenario.names, scenario.label);
    if (!scenario.namesOmitStillRunning) {
      assert.equal(
        names.length > 0,
        conclusion === 'some-failing',
        `${scenario.label}: names are non-empty exactly when some-failing`,
      );
    }
  }
});

// --- #4349: a non-required action_required run does not hold F2 --------------

test('#4349: with every run non-required, an action_required run is ignored, a failure still holds, and a waiting run still waits', () => {
  const nonRequired = { allRunsNonRequired: true };
  const scenarios: {
    label: string;
    checks: ReturnType<typeof presentRun>[];
    identityUnresolved?: string[];
    conclusion: string;
    names: string[];
  }[] = [
    {
      label: 'a sole action_required run is ignored, leaving no run at all',
      checks: [presentRun('a', 'ACTION_REQUIRED')],
      conclusion: 'none',
      names: [],
    },
    {
      label: 'an action_required run beside a passing run leaves it passing',
      checks: [presentRun('a', 'ACTION_REQUIRED'), presentRun('b', 'SUCCESS')],
      conclusion: 'all-passing',
      names: [],
    },
    {
      label: 'an action_required run beside a still-running run still waits',
      checks: [presentRun('a', 'ACTION_REQUIRED'), presentRun('b', 'QUEUED')],
      conclusion: 'pending',
      names: [],
    },
    {
      label:
        'an action_required run beside a failure still holds on the failure',
      checks: [presentRun('a', 'ACTION_REQUIRED'), presentRun('b', 'FAILURE')],
      conclusion: 'some-failing',
      names: ['b'],
    },
    {
      label: 'a newer action_required run does not hide an older failure',
      checks: [
        {
          ...presentRun('a', 'FAILURE'),
          completedAt: '2026-06-25T10:00:00Z',
        },
        {
          ...presentRun('a', 'ACTION_REQUIRED'),
          completedAt: '2026-06-25T11:00:00Z',
        },
      ],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a later passing rerun of an action_required run passes',
      checks: [
        {
          ...presentRun('a', 'ACTION_REQUIRED'),
          completedAt: '2026-06-25T10:00:00Z',
        },
        {
          ...presentRun('a', 'SUCCESS'),
          completedAt: '2026-06-25T11:00:00Z',
        },
      ],
      conclusion: 'all-passing',
      names: [],
    },
    {
      label: 'an identity-unresolved action_required run still fails closed',
      checks: [presentRun('a', 'ACTION_REQUIRED'), presentRun('b', 'SUCCESS')],
      identityUnresolved: ['a'],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a waiver-covered action_required run counts as skipped',
      checks: [presentRun('a', 'ACTION_REQUIRED', true)],
      conclusion: 'all-passing',
      names: [],
    },
    {
      label: 'a sole non-required failure still holds',
      checks: [presentRun('a', 'FAILURE')],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a sole timed-out run still holds',
      checks: [presentRun('a', 'TIMED_OUT')],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a sole startup failure still holds',
      checks: [presentRun('a', 'STARTUP_FAILURE')],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a sole stale run still holds',
      checks: [presentRun('a', 'STALE')],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a sole error status still holds',
      checks: [presentRun('a', 'ERROR')],
      conclusion: 'some-failing',
      names: ['a'],
    },
    {
      label: 'a lone cancelled run with no later run keeps its pending reading',
      checks: [presentRun('a', 'CANCELLED')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'a sole waiting run waits',
      checks: [presentRun('a', 'WAITING')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'a sole queued run waits',
      checks: [presentRun('a', 'QUEUED')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'a sole in-progress run waits',
      checks: [presentRun('a', 'IN_PROGRESS')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'a sole still-running commit status waits instead of holding',
      checks: [presentRun('a', 'PENDING')],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'an expected or requested status beside a pass waits',
      checks: [
        presentRun('a', 'EXPECTED'),
        presentRun('b', 'REQUESTED'),
        presentRun('c', 'SUCCESS'),
      ],
      conclusion: 'pending',
      names: [],
    },
    {
      label: 'a still-running commit status beside a failure names the failure',
      checks: [presentRun('a', 'PENDING'), presentRun('b', 'FAILURE')],
      conclusion: 'some-failing',
      names: ['b'],
    },
    {
      label: 'an unrecognized state still holds',
      checks: [presentRun('a', 'MYSTERY'), presentRun('b', 'SUCCESS')],
      conclusion: 'some-failing',
      names: ['a'],
    },
  ];
  for (const scenario of scenarios) {
    const unresolved = new Set(scenario.identityUnresolved ?? []);
    const conclusion = resolvePresentRunConclusion(
      scenario.checks,
      unresolved,
      nonRequired,
    );
    const names = listBlockingPresentRunNames(
      scenario.checks,
      unresolved,
      nonRequired,
    );
    assert.equal(conclusion, scenario.conclusion, scenario.label);
    assert.deepEqual(names, scenario.names, scenario.label);
    assert.equal(
      names.length > 0,
      conclusion === 'some-failing',
      `${scenario.label}: names are non-empty exactly when some-failing`,
    );
  }
});

test('#4349: without the non-required flag an action_required or commit-status run keeps its previous reading', () => {
  // The default is the required-check reading: a caller that does not say
  // every run is non-required keeps `ACTION_REQUIRED` in the failure family
  // and a still-running commit status at `some-failing`.
  const actionRequired = [presentRun('a', 'ACTION_REQUIRED')];
  assert.equal(resolvePresentRunConclusion(actionRequired), 'some-failing');
  assert.deepEqual(listBlockingPresentRunNames(actionRequired), ['a']);
  assert.equal(
    resolvePresentRunConclusion(actionRequired, new Set(), {
      allRunsNonRequired: false,
    }),
    'some-failing',
  );
  assert.equal(
    resolvePresentRunConclusion([presentRun('a', 'PENDING')]),
    'some-failing',
  );
});

test('STALE_THREAD_DISPOSITION_HINT names the reply that clears a thread and stays wording-safe (#3670)', () => {
  // The wording the gate rules support: a NEW marker-first reply, after the
  // newest non-disposition comment; a plain-prose reply or an edited
  // disposition does not count.
  assert.match(STALE_THREAD_DISPOSITION_HINT, /NEW marker-first/);
  assert.match(STALE_THREAD_DISPOSITION_HINT, /\*\*Accepted\*\*/);
  assert.match(STALE_THREAD_DISPOSITION_HINT, /\*\*Rejected\*\*/);
  assert.match(STALE_THREAD_DISPOSITION_HINT, /newest non-disposition comment/);
  assert.match(STALE_THREAD_DISPOSITION_HINT, /plain-prose reply/);
  assert.match(STALE_THREAD_DISPOSITION_HINT, /edited disposition/);
  // A repeating no-new-content advisory-bot reply needs a hold, not a reply.
  assert.match(STALE_THREAD_DISPOSITION_HINT, /post a hold comment/);
  // A single line, so it reads cleanly in the JSON output.
  assert.equal(STALE_THREAD_DISPOSITION_HINT.includes('\n'), false);
});

// The needs-decision route (docs/idd-review-policy-profiles.md, "Needs-decision
// deferral") replies with the existing `**Rejected**` disposition shape, so
// the F2/F3 gate must credit it exactly like an ordinary deferral.
test('isDispositionComment credits the needs-decision deferral reply, with and without the reply stamp', () => {
  const reply =
    '**Rejected** — deferred to follow-up issue #3790 (needs-decision; the check the claim needs has no route in E5): the claim could not be verified, so the follow-up records it as unverified';
  assert.equal(isDispositionComment({ body: reply }), true);
  assert.equal(
    isDispositionComment({
      body: `${reply}\n\n<!-- idd-skill-review-reply -->`,
    }),
    true,
  );
  assert.equal(isDispositionComment({ body: `Not a marker: ${reply}` }), false);
});

// The wave gradient (docs/idd-review-policy-profiles.md, "Wave-gradient
// urgency defer") adds `; step <k>` to the urgency clause of the same
// `**Rejected**` deferral reply, so it must stay a recognized disposition.
test('isDispositionComment credits an urgency deferral reply that carries the step suffix', () => {
  const reply =
    '**Rejected** — deferred to follow-up issue #5 (urgency low; severity high; step 1): reason';
  assert.equal(isDispositionComment({ body: reply }), true);
  assert.equal(
    isDispositionComment({
      body: `${reply}\n\n<!-- idd-skill-review-reply -->`,
    }),
    true,
  );
  assert.equal(
    isDispositionComment({
      body: '**Rejected** — deferred to follow-up issue #5 (urgency medium; severity medium, Copilot high; step 2): reason',
    }),
    true,
  );
  assert.equal(isDispositionComment({ body: `Not a marker: ${reply}` }), false);
});

// Forced-handoff refusal causes (kurone-kito/idd-skill#3873). The explainer
// and the boolean gate share one check order, so these tests pin both.
const REFUSAL_ACTIVE_CLAIM = {
  agentId: 'old-agent',
  claimId: 'old-claim',
  supersedes: 'none',
  branch: 'issue/1-task',
  createdAt: '2026-05-12T09:00:00Z',
};

function refusalMarker(
  contextScope: 'issue-plus-pr' | 'issue-only',
  createdAt: string,
  linkedPr = '341',
) {
  const payload: Record<string, unknown> = {
    oldAgentId: REFUSAL_ACTIVE_CLAIM.agentId,
    oldClaimId: REFUSAL_ACTIVE_CLAIM.claimId,
    newAgentId: 'new-agent',
    newClaimId: 'new-claim',
    branch: REFUSAL_ACTIVE_CLAIM.branch,
    forcedBy: 'maintainer',
    reason: 'operator-approved-recovery',
    timestamp: createdAt,
    contextScope,
  };
  if (contextScope === 'issue-plus-pr') payload.linkedPr = linkedPr;
  const marker = parseForcedHandoffComment(
    renderForcedHandoffComment(payload),
    createdAt,
  );
  assert.ok(marker, 'the rendered forced-handoff marker must parse');
  return marker;
}

const REFUSAL_EXPECTED_PRS = new Set([normalizeLinkedPrReference('341')]);
const REFUSAL_PR_FIRST_COMMIT = '2026-05-12T11:00:00Z';

test('refusal explainer names the cause of each refusal, and null when the gate honors the marker', () => {
  const issuePlus = refusalMarker('issue-plus-pr', '2026-05-12T11:30:00Z');
  const onlyBefore = refusalMarker('issue-only', '2026-05-12T10:00:00Z');
  const onlyAfter = refusalMarker('issue-only', '2026-05-12T12:00:00Z');
  const explain = (overrides: Record<string, unknown>) =>
    buildForcedHandoffRefusalExplainer({
      forcedHandoffEnabled: true,
      expectedLinkedPrReferences: REFUSAL_EXPECTED_PRS,
      prFirstCommitAt: REFUSAL_PR_FIRST_COMMIT,
      ...overrides,
    });

  assert.equal(
    explain({ forcedHandoffEnabled: false })(issuePlus),
    'mode-disabled',
  );
  assert.equal(
    explain({ forcedHandoffEnabled: false })(onlyBefore),
    'mode-disabled',
  );
  assert.equal(
    explain({ linkedPrLookupFailed: true })(onlyBefore),
    'linked-pr-lookup-failed',
  );
  assert.equal(
    explain({ linkedPrLookupFailed: true, prFirstCommitAt: null })(onlyBefore),
    'linked-pr-lookup-failed',
    'a failed commit read must be reported as the lookup failure, not as an unknown first-commit time',
  );
  assert.equal(explain({ linkedPrLookupFailed: true })(issuePlus), null);
  assert.equal(explain({})(issuePlus), null);
  assert.equal(
    explain({ expectedLinkedPrReferences: new Set(['999']) })(issuePlus),
    'pr-scope-mismatch',
  );
  assert.equal(explain({})(onlyBefore), null);
  assert.equal(explain({})(onlyAfter), 'issue-only-not-before-first-commit');
  assert.equal(
    explain({ prFirstCommitAt: null })(onlyBefore),
    'first-commit-time-unknown',
  );
  assert.equal(
    explain({ expectedLinkedPrReferences: new Set() })(onlyAfter),
    null,
    'with no open linked PR backing the claim, every marker is honored',
  );
});

test('the boolean gate honors exactly the markers the refusal explainer does not refuse', () => {
  const markers = [
    refusalMarker('issue-plus-pr', '2026-05-12T11:30:00Z'),
    refusalMarker('issue-plus-pr', '2026-05-12T11:30:00Z', '999'),
    refusalMarker('issue-only', '2026-05-12T10:00:00Z'),
    refusalMarker('issue-only', '2026-05-12T12:00:00Z'),
  ];
  for (const enabled of [true, false]) {
    for (const refs of [REFUSAL_EXPECTED_PRS, new Set<string>()]) {
      for (const prFirstCommitAt of [REFUSAL_PR_FIRST_COMMIT, null]) {
        const options = {
          forcedHandoffEnabled: enabled,
          expectedLinkedPrReferences: refs,
          prFirstCommitAt,
        };
        const gate = buildForcedHandoffEnableGate(options);
        const explain = buildForcedHandoffRefusalExplainer(options);
        for (const marker of markers) {
          assert.equal(gate(marker), explain(marker) === null);
        }
      }
    }
  }
});

function refusalEvent(body: string) {
  return {
    author: { login: 'maintainer' },
    body,
    createdAt: '2026-05-12T11:30:00Z',
    lastEditedAt: null,
  };
}

function refusalEventBody(scope: 'issue-plus-pr', linkedPr: string) {
  return renderForcedHandoffComment({
    oldAgentId: REFUSAL_ACTIVE_CLAIM.agentId,
    oldClaimId: REFUSAL_ACTIVE_CLAIM.claimId,
    newAgentId: 'new-agent',
    newClaimId: 'new-claim',
    branch: REFUSAL_ACTIVE_CLAIM.branch,
    linkedPr,
    forcedBy: 'maintainer',
    reason: 'operator-approved-recovery',
    timestamp: '2026-05-12T11:30:00Z',
    contextScope: scope,
  });
}

test('applyClaimEvent reports the explained cause of a refused marker, and mode-disabled without the option', () => {
  const body = refusalEventBody('issue-plus-pr', '341');
  const reasons: string[] = [];
  const onIgnoredForcedHandoff = ({ reason }: { reason: string }) => {
    reasons.push(reason);
  };
  const base = {
    isTrustedAuthor: () => true,
    isForcedHandoffEnabled: () => false,
    onIgnoredForcedHandoff,
  };

  assert.deepEqual(
    applyClaimEvent(REFUSAL_ACTIVE_CLAIM, refusalEvent(body), base),
    REFUSAL_ACTIVE_CLAIM,
  );
  assert.deepEqual(
    applyClaimEvent(REFUSAL_ACTIVE_CLAIM, refusalEvent(body), {
      ...base,
      explainForcedHandoffRefusal: () => 'pr-scope-mismatch',
    }),
    REFUSAL_ACTIVE_CLAIM,
  );
  assert.deepEqual(
    applyClaimEvent(REFUSAL_ACTIVE_CLAIM, refusalEvent(body), {
      ...base,
      explainForcedHandoffRefusal: () => null,
    }),
    REFUSAL_ACTIVE_CLAIM,
  );
  assert.deepEqual(reasons, [
    'mode-disabled',
    'pr-scope-mismatch',
    'mode-disabled',
  ]);
});

test('applyClaimEvent reports a failed check the caller enabled, not the gate cause', () => {
  const body = refusalEventBody('issue-plus-pr', '341');
  const reasons: string[] = [];
  const base = {
    isTrustedAuthor: () => true,
    isForcedHandoffEnabled: () => false,
    onIgnoredForcedHandoff: ({ reason }: { reason: string }) => {
      reasons.push(reason);
    },
    explainForcedHandoffRefusal: () => 'mode-disabled' as const,
  };

  // The marker names 'maintainer' as forcedBy. An author who is not
  // 'maintainer' fails the enabled author-match check, so that reason wins.
  applyClaimEvent(REFUSAL_ACTIVE_CLAIM, refusalEvent(body), {
    ...base,
    requireAuthorMatchesForcedBy: true,
    isAuthorizedForcedHandoff: () => true,
  });
  applyClaimEvent(
    REFUSAL_ACTIVE_CLAIM,
    { ...refusalEvent(body), author: { login: 'someone-else' } },
    { ...base, requireAuthorMatchesForcedBy: true },
  );
  // An enabled authorization check that refuses wins over the gate cause,
  // even while the mode is off.
  applyClaimEvent(REFUSAL_ACTIVE_CLAIM, refusalEvent(body), {
    ...base,
    isAuthorizedForcedHandoff: () => false,
  });

  assert.deepEqual(reasons, [
    'mode-disabled',
    'author-forced-by-mismatch',
    'forced-by-unauthorized',
  ]);
});

test('applyClaimEvent reports the gate cause when the authorization lookup throws for a refused marker', () => {
  const body = refusalEventBody('issue-plus-pr', '341');
  const reasons: string[] = [];
  assert.doesNotThrow(() => {
    applyClaimEvent(REFUSAL_ACTIVE_CLAIM, refusalEvent(body), {
      isTrustedAuthor: () => true,
      isForcedHandoffEnabled: () => false,
      isAuthorizedForcedHandoff: () => {
        throw new Error('permission API unavailable');
      },
      explainForcedHandoffRefusal: () => 'pr-scope-mismatch',
      onIgnoredForcedHandoff: ({ reason }) => {
        reasons.push(reason);
      },
    });
  });
  assert.deepEqual(reasons, ['pr-scope-mismatch']);
});

test('a legacy caller that passes only the boolean gate still reports mode-disabled through the trace', () => {
  // resolveActiveClaimWithForcedHandoffTrace normalizes its options before
  // applyClaimEvent sees them. The omitted explainer and authorization must
  // still count as omitted, so the reason stays mode-disabled.
  const events = [
    {
      author: { login: 'kurone-kito' },
      createdAt: '2026-05-12T09:00:00Z',
      lastEditedAt: null,
      body: '<!-- claimed-by: old-agent old-claim supersedes: none 2026-05-12T09:00:00Z branch: issue/1-task -->',
    },
    refusalEvent(refusalEventBody('issue-plus-pr', '341')),
  ];
  const reasons: string[] = [];
  resolveActiveClaimWithForcedHandoffTrace(events, {
    isTrustedAuthor: () => true,
    isForcedHandoffEnabled: () => false,
    onIgnoredForcedHandoff: ({ reason }) => {
      reasons.push(reason);
    },
  });
  assert.deepEqual(reasons, ['mode-disabled']);
});

test('forced-handoff trace keeps only accepted edges and breaks on release or an independent claim', () => {
  const branch = 'issue/50-task';
  const claim = (
    agentId: string,
    claimId: string,
    supersedes: string,
    createdAt: string,
  ) => ({
    author: { login: 'maintainer' },
    createdAt,
    lastEditedAt: null,
    body: `<!-- claimed-by: ${agentId} ${claimId} supersedes: ${supersedes} ${createdAt} branch: ${branch} -->`,
  });
  const handoff = (
    oldAgentId: string,
    oldClaimId: string,
    newAgentId: string,
    newClaimId: string,
    createdAt: string,
    options: {
      author?: string;
      forcedBy?: string;
      linkedPr?: string;
      branch?: string;
    } = {},
  ) => {
    const payload = {
      oldAgentId,
      oldClaimId,
      newAgentId,
      newClaimId,
      branch: options.branch ?? branch,
      forcedBy: options.forcedBy ?? 'maintainer',
      reason: 'handoff',
      timestamp: createdAt,
      contextScope: 'issue-plus-pr',
      linkedPr: options.linkedPr ?? '77',
    };
    return {
      author: { login: options.author ?? 'maintainer' },
      createdAt,
      lastEditedAt: null,
      body: `<!-- forced-handoff: ${JSON.stringify(payload)} -->\n\n_maintainer: forced handoff — IDD automation marker. Do not edit._`,
    };
  };
  const events = [
    claim('agent-a', 'claim-a', 'none', '2026-06-01T10:00:00Z'),
    handoff('agent-a', 'claim-a', 'agent-b', 'claim-b', '2026-06-01T10:01:00Z'),
    handoff(
      'agent-b',
      'claim-b',
      'agent-x',
      'claim-unauthorized',
      '2026-06-01T10:02:00Z',
      { forcedBy: 'unauthorized' },
    ),
    handoff(
      'agent-b',
      'claim-b',
      'agent-y',
      'claim-wrong-pr',
      '2026-06-01T10:03:00Z',
      { linkedPr: '88' },
    ),
    handoff(
      'agent-b',
      'claim-b',
      'agent-y',
      'claim-wrong-branch',
      '2026-06-01T10:04:00Z',
      { branch: 'issue/51-other' },
    ),
    handoff(
      'agent-b',
      'claim-b',
      'agent-z',
      'claim-untrusted',
      '2026-06-01T10:05:00Z',
      { author: 'stranger' },
    ),
    {
      ...handoff(
        'agent-b',
        'claim-b',
        'agent-z',
        'claim-edited',
        '2026-06-01T10:06:00Z',
      ),
      lastEditedAt: '2026-06-01T10:07:00Z',
    },
    handoff('agent-b', 'claim-b', 'agent-c', 'claim-c', '2026-06-01T10:08:00Z'),
  ];
  const options = {
    isTrustedAuthor: (login: string) => login === 'maintainer',
    isForcedHandoffEnabled: buildForcedHandoffEnableGate({
      forcedHandoffEnabled: true,
      expectedLinkedPrReferences: new Set(['77']),
    }),
    isAuthorizedForcedHandoff: (forcedBy: string) => forcedBy === 'maintainer',
    requireAuthorMatchesForcedBy: true,
  };

  const trace = resolveActiveClaimWithForcedHandoffTrace(events, options);
  assert.equal(trace.activeClaim?.claimId, 'claim-c');
  assert.deepEqual(
    trace.verifiedForcedHandoffChain.map((entry) => [
      entry.oldClaimId,
      entry.newClaimId,
      entry.createdAt,
    ]),
    [
      ['claim-a', 'claim-b', '2026-06-01T10:01:00Z'],
      ['claim-b', 'claim-c', '2026-06-01T10:08:00Z'],
    ],
  );

  const releaseEvent = {
    author: { login: 'maintainer' },
    createdAt: '2026-06-01T10:09:00Z',
    lastEditedAt: null,
    body: '<!-- unclaimed-by: agent-c claim-c 2026-06-01T10:09:00Z -->',
  };
  const released = resolveActiveClaimWithForcedHandoffTrace(
    [...events, releaseEvent],
    options,
  );
  assert.equal(released.activeClaim, null);
  assert.deepEqual(released.verifiedForcedHandoffChain, []);

  const afterRelease = resolveActiveClaimWithForcedHandoffTrace(
    [
      ...events,
      releaseEvent,
      claim('agent-d', 'claim-after-release', 'none', '2026-06-01T10:10:00Z'),
      handoff(
        'agent-d',
        'claim-after-release',
        'agent-e',
        'claim-after-release-successor',
        '2026-06-01T10:11:00Z',
      ),
    ],
    options,
  );
  assert.equal(
    afterRelease.activeClaim?.claimId,
    'claim-after-release-successor',
  );
  assert.deepEqual(
    afterRelease.verifiedForcedHandoffChain.map((entry) => [
      entry.oldClaimId,
      entry.newClaimId,
    ]),
    [['claim-after-release', 'claim-after-release-successor']],
  );

  const independent = resolveActiveClaimWithForcedHandoffTrace(
    [
      ...events,
      claim('agent-d', 'claim-independent', 'claim-c', '2026-06-02T10:00:00Z'),
    ],
    { ...options, isStale: () => true },
  );
  assert.equal(independent.activeClaim?.claimId, 'claim-independent');
  assert.deepEqual(independent.verifiedForcedHandoffChain, []);

  const afterIndependentClaim = resolveActiveClaimWithForcedHandoffTrace(
    [
      ...events,
      claim('agent-d', 'claim-independent', 'claim-c', '2026-06-02T10:00:00Z'),
      handoff(
        'agent-d',
        'claim-independent',
        'agent-e',
        'claim-independent-successor',
        '2026-06-02T10:01:00Z',
      ),
    ],
    { ...options, isStale: () => true },
  );
  assert.equal(
    afterIndependentClaim.activeClaim?.claimId,
    'claim-independent-successor',
  );
  assert.deepEqual(
    afterIndependentClaim.verifiedForcedHandoffChain.map((entry) => [
      entry.oldClaimId,
      entry.newClaimId,
    ]),
    [['claim-independent', 'claim-independent-successor']],
  );
});

test('an unparseable first-commit time is reported as unknown, like a missing one', () => {
  const explain = buildForcedHandoffRefusalExplainer({
    forcedHandoffEnabled: true,
    expectedLinkedPrReferences: new Set(['341']),
    prFirstCommitAt: 'not-a-date',
  });
  assert.equal(
    explain(refusalMarker('issue-only', '2026-05-12T10:00:00Z')),
    'first-commit-time-unknown',
  );
});

// --- #4401: the latest-passing completion filter still uppercases its state.

test('#4401: buildActivitySnapshotSummary counts a lowercase passing state and not a lowercase cancelled one', () => {
  const completedAt = '2026-10-15T20:00:00Z';
  const options = {
    trustedMarkerLogins: ['dual-bot'],
    advisoryBotLogins: ['dual-bot'],
    advisoryBotLoginsSource: 'config',
    dispositionAuthorLogins: ['dual-bot'],
  };
  const passing = buildActivitySnapshotSummary(
    { checks: [{ name: 'ci', state: 'success', completedAt }] },
    options,
  );
  assert.equal(passing.latestPassingCiCompletedAt, completedAt);
  const cancelled = buildActivitySnapshotSummary(
    { checks: [{ name: 'ci', state: 'cancelled', completedAt }] },
    options,
  );
  assert.equal(cancelled.latestPassingCiCompletedAt, 'none');
});

// --- Issue #5739 (roadmap #5734): the plan-limit verdict and the union -----

test('resolvePlanLimitedRequiredChecks: every row of the decision table', () => {
  const list = ['local/ci', ' local/idd-doctor '];
  // A plan 403, every other read readable, a declared list: no hold, the list
  // counts, and the report says no server-side gate exists.
  assert.deepEqual(
    resolvePlanLimitedRequiredChecks({
      planLimited: true,
      untrustedNotFound: false,
      substituteRequiredChecks: list,
    }),
    {
      protectionReadsUnreadable: false,
      substituteRequiredCheckNames: ['local/ci', 'local/idd-doctor'],
      planLimitedHold: false,
      serverSideGate: false,
    },
  );
  // The same with no list (unset, empty, or only blanks): the hold case.
  for (const substituteRequiredChecks of [undefined, null, [], ['', ' ']]) {
    assert.deepEqual(
      resolvePlanLimitedRequiredChecks({
        planLimited: true,
        untrustedNotFound: false,
        substituteRequiredChecks,
      }),
      {
        protectionReadsUnreadable: true,
        substituteRequiredCheckNames: [],
        planLimitedHold: true,
        serverSideGate: false,
      },
    );
  }
  // An untrusted 404 beside a plan 403 always wins: unreadable, the list is
  // ignored, and serverSideGate is absent.
  for (const substituteRequiredChecks of [[], list]) {
    const verdict = resolvePlanLimitedRequiredChecks({
      planLimited: true,
      untrustedNotFound: true,
      substituteRequiredChecks,
    });
    assert.equal(verdict.protectionReadsUnreadable, true);
    assert.deepEqual(verdict.substituteRequiredCheckNames, []);
    assert.equal(verdict.planLimitedHold, false);
    assert.equal('serverSideGate' in verdict, false);
  }
  // A ruleset detail 404 suppresses serverSideGate and nothing else.
  const detail = resolvePlanLimitedRequiredChecks({
    planLimited: true,
    untrustedNotFound: false,
    rulesetDetailUnreadable: true,
    substituteRequiredChecks: list,
  });
  assert.equal(detail.protectionReadsUnreadable, false);
  assert.deepEqual(detail.substituteRequiredCheckNames, [
    'local/ci',
    'local/idd-doctor',
  ]);
  assert.equal('serverSideGate' in detail, false);
  // Without a plan 403 the list is ignored and nothing is reported.
  assert.deepEqual(
    resolvePlanLimitedRequiredChecks({
      planLimited: false,
      untrustedNotFound: false,
      substituteRequiredChecks: list,
    }),
    {
      protectionReadsUnreadable: false,
      substituteRequiredCheckNames: [],
      planLimitedHold: false,
    },
  );
  assert.equal(
    resolvePlanLimitedRequiredChecks({
      planLimited: false,
      untrustedNotFound: true,
    }).protectionReadsUnreadable,
    true,
  );
});

test('summarizeRequiredChecks: the declared names join the readable required names as a union, with the list set and unset', () => {
  const rules = [
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'lint' }] },
    },
  ];
  const checks = [
    { name: 'lint', state: 'SUCCESS' },
    { name: 'local/ci', state: 'SUCCESS' },
  ];
  // List unset: only the readable name is required, and serverSideGate is not
  // reported.
  const unset = summarizeRequiredChecks(checks, rules, {}, {});
  assert.deepEqual(unset.requiredCheckNames, ['lint']);
  assert.equal('serverSideGate' in unset, false);
  // List set: the union, deduplicated, and the verdict passes.
  const set = summarizeRequiredChecks(
    checks,
    rules,
    {},
    {
      substituteRequiredCheckNames: ['local/ci', 'lint'],
      serverSideGate: false,
    },
  );
  assert.deepEqual(set.requiredCheckNames, ['lint', 'local/ci']);
  assert.equal(set.requiredChecksPassing, true);
  assert.equal(set.serverSideGate, false);
  // A declared name with no run is handled as a required check with no run.
  const missing = summarizeRequiredChecks(
    [{ name: 'lint', state: 'SUCCESS' }],
    rules,
    {},
    { substituteRequiredCheckNames: ['local/ci'] },
  );
  assert.equal(missing.requiredChecksPassing, false);
  assert.equal(missing.requiredChecksGenerated, false);
  // With no readable required name, the declared names alone are required, so
  // the set is not "no required checks".
  const listOnly = summarizeRequiredChecks(
    [{ name: 'local/ci', state: 'SUCCESS' }],
    [],
    {},
    { substituteRequiredCheckNames: ['local/ci'] },
  );
  assert.equal(listOnly.noRequiredChecksConfigured, false);
  assert.equal(listOnly.requiredChecksPassing, true);
  // A declared name goes through the same global-only ignore handling.
  const ignored = summarizeRequiredChecks(
    [{ name: 'build', state: 'SUCCESS' }],
    [],
    {},
    {
      substituteRequiredCheckNames: ['local/ci'],
      ignoredRequiredCheckNames: ['local/ci'],
    },
  );
  assert.deepEqual(ignored.requiredCheckNames, []);
});
