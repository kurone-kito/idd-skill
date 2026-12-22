import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReviewQuietWindowInput } from '../src/scripts/protocol-helpers.mts';
import {
  appendReviewReplyStamp,
  evaluateReviewQuietWindow,
  isCountedComment,
  isCountedReview,
  normalizeReviewerLogin,
  toSecondPrecisionIso,
} from '../src/scripts/protocol-helpers.mts';

const HEAD = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const BASE = '2026-12-21T00:00:00Z';
const PREFIX = 'idd-skill';
const CODERABBIT = 'coderabbitai[bot]';
const COPILOT = 'copilot-pull-request-reviewer[bot]';

/** The ISO time `min` minutes after the head was observed. */
const at = (min: number): string =>
  toSecondPrecisionIso(new Date(Date.parse(BASE) + min * 60_000));

type ReviewInput = ReviewQuietWindowInput['reviews'][number];

const review = (
  authorLogin: string,
  minute: number,
  overrides: Partial<ReviewInput> = {},
): ReviewInput => ({
  authorLogin,
  commitId: HEAD,
  submittedAt: at(minute),
  state: 'COMMENTED',
  body: 'Looks fine.',
  ...overrides,
});

const quietInput = (
  overrides: Partial<ReviewQuietWindowInput> = {},
): ReviewQuietWindowInput => ({
  headSha: HEAD,
  headObservedAt: BASE,
  headCommittedAt: '',
  reviews: [],
  threadComments: [],
  issueComments: [],
  pendingRequestCount: 0,
  unresolvedThreadCount: 0,
  expectedReviewers: [],
  quietWindowMinutes: 30,
  skipHeadSha: null,
  now: at(10),
  markerPrefix: PREFIX,
  ...overrides,
});

const STAMPED = appendReviewReplyStamp('**Accepted**', PREFIX);

test('with no activity the wait lasts until the window after the head time', () => {
  const waiting = evaluateReviewQuietWindow(quietInput({ now: at(10) }));
  assert.equal(waiting.outcome, 'WAIT');
  assert.equal(waiting.anchorAt, BASE);
  assert.equal(waiting.quietUntil, at(30));
  assert.deepEqual(waiting.reviewersOnHead, []);
  assert.deepEqual(waiting.missingReviewers, []);

  const elapsed = evaluateReviewQuietWindow(quietInput({ now: at(31) }));
  assert.equal(elapsed.outcome, 'QUIET_ELAPSED');
  assert.equal(elapsed.quietUntil, at(30));
});

test('the quiet window is elapsed exactly at quietUntil, not one second before', () => {
  assert.equal(
    evaluateReviewQuietWindow(quietInput({ now: at(30) })).outcome,
    'QUIET_ELAPSED',
  );
  assert.equal(
    evaluateReviewQuietWindow(quietInput({ now: at(29) })).outcome,
    'WAIT',
  );
});

test('every expected reviewer on the head with nothing pending is an early exit', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({ reviews: [review(CODERABBIT, 5)], now: at(6) }),
  );
  assert.equal(result.outcome, 'EARLY_EXIT');
  assert.deepEqual(result.reviewersOnHead, ['coderabbitai']);
  assert.deepEqual(result.missingReviewers, []);
});

test('a reviewer who reviewed only an older commit is missing and blocks the early exit', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      reviews: [review(CODERABBIT, 5), review(COPILOT, 3, { commitId: OLDER })],
      now: at(6),
    }),
  );
  assert.equal(result.outcome, 'WAIT');
  assert.deepEqual(result.reviewersOnHead, ['coderabbitai']);
  assert.deepEqual(result.missingReviewers, ['copilot']);
});

test('a counted review on an older commit still moves the anchor', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({ reviews: [review(COPILOT, 8, { commitId: OLDER })] }),
  );
  assert.equal(result.anchorAt, at(8));
  assert.equal(result.quietUntil, at(38));
});

test('an expected reviewer with no review, a pending request, an unreadable pending count, or an unresolved thread blocks the early exit', () => {
  const base = quietInput({ reviews: [review(CODERABBIT, 5)], now: at(6) });
  const missing = evaluateReviewQuietWindow({
    ...base,
    expectedReviewers: ['chatgpt-codex-connector[bot]'],
  });
  assert.equal(missing.outcome, 'WAIT');
  assert.deepEqual(missing.missingReviewers, ['chatgpt-codex-connector']);

  assert.equal(
    evaluateReviewQuietWindow({ ...base, pendingRequestCount: 1 }).outcome,
    'WAIT',
  );
  assert.equal(
    evaluateReviewQuietWindow({ ...base, pendingRequestCount: null }).outcome,
    'WAIT',
  );
  assert.equal(
    evaluateReviewQuietWindow({ ...base, unresolvedThreadCount: 1 }).outcome,
    'WAIT',
  );
});

test('an unreadable pending count blocks only the early exit, not the elapsed window', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      reviews: [review(CODERABBIT, 5)],
      pendingRequestCount: null,
      now: at(40),
    }),
  );
  assert.equal(result.outcome, 'QUIET_ELAPSED');
  assert.equal(result.quietUntil, at(35));
  assert.equal(result.pendingRequestCount, null);
});

test('reviews that are not review activity neither count nor move the anchor', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      reviews: [
        review(CODERABBIT, 8, { body: '' }),
        review('someone', 9, { body: STAMPED }),
        review('someone-else', 10, { body: `<!-- ${PREFIX}-hold -->\nnote` }),
        review('drafting', 11, { state: 'PENDING', body: 'draft text' }),
      ],
      now: at(12),
    }),
  );
  assert.deepEqual(result.reviewersOnHead, []);
  assert.equal(result.anchorAt, BASE);
  assert.equal(result.outcome, 'WAIT');
});

test('a reply stamp spelled without a space or in capitals is still not review activity', () => {
  for (const body of [
    `Accepted.\n<!--${PREFIX}-review-reply-->`,
    `Accepted.\n<!--  ${PREFIX.toUpperCase()}-review-reply  -->`,
  ]) {
    assert.equal(isCountedReview({ state: 'COMMENTED', body }, PREFIX), false);
    assert.equal(isCountedComment({ body }, PREFIX), false);
  }
  assert.equal(
    isCountedReview({ state: 'COMMENTED', body: 'A real finding.' }, PREFIX),
    true,
  );
  assert.equal(isCountedComment({ body: 'A real remark.' }, PREFIX), true);
});

test('reviewers on the head are sorted and de-duplicated', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      reviews: [
        review('zeta', 4),
        review('alpha', 5),
        review('Zeta[bot]', 6),
        review('alpha', 7),
      ],
      now: at(8),
    }),
  );
  assert.deepEqual(result.reviewersOnHead, ['alpha', 'zeta']);
});

test('a comment review with only whitespace in the body does not count', () => {
  assert.equal(
    isCountedReview({ state: 'COMMENTED', body: ' \n\t ' }, PREFIX),
    false,
  );
  assert.equal(
    isCountedReview({ state: 'APPROVED', body: ' \n ' }, PREFIX),
    true,
  );
});

test('an approval or a change request counts even with an empty body', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      reviews: [
        review('approver', 5, { state: 'APPROVED', body: '' }),
        review('blocker', 6, { state: 'CHANGES_REQUESTED', body: '' }),
      ],
      now: at(7),
    }),
  );
  assert.deepEqual(result.reviewersOnHead, ['approver', 'blocker']);
  assert.equal(result.anchorAt, at(6));
  assert.equal(result.outcome, 'EARLY_EXIT');
});

test('an issue comment without a marker moves the anchor to its latest time', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      issueComments: [
        { body: 'thanks', createdAt: at(15), updatedAt: at(20) },
        { body: 'late', createdAt: at(22), updatedAt: at(21) },
      ],
      now: at(40),
    }),
  );
  assert.equal(result.outcome, 'WAIT');
  assert.equal(result.anchorAt, at(22));
  assert.equal(result.quietUntil, at(52));
});

test('thread comments move the anchor and a marker comment does not', () => {
  const moved = evaluateReviewQuietWindow(
    quietInput({
      threadComments: [{ body: 'nit', createdAt: at(12), updatedAt: at(14) }],
    }),
  );
  assert.equal(moved.anchorAt, at(14));

  const ignored = evaluateReviewQuietWindow(
    quietInput({
      threadComments: [{ body: STAMPED, createdAt: at(12), updatedAt: at(14) }],
      issueComments: [
        {
          body: `<!-- ${PREFIX}-claim -->\nclaimed`,
          createdAt: at(16),
          updatedAt: at(18),
        },
      ],
    }),
  );
  assert.equal(ignored.anchorAt, BASE);
});

test('a zero window with no reviews elapses at once', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({ quietWindowMinutes: 0 }),
  );
  assert.equal(result.outcome, 'QUIET_ELAPSED');
  assert.equal(result.quietUntil, BASE);
});

test('with no known time the anchor and quietUntil are null and the wait never ends', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      headObservedAt: '',
      headCommittedAt: '',
      quietWindowMinutes: 0,
    }),
  );
  assert.equal(result.outcome, 'WAIT');
  assert.equal(result.anchorAt, null);
  assert.equal(result.quietUntil, null);
});

test('the head time falls back to headCommittedAt only when headObservedAt is empty', () => {
  const fallback = evaluateReviewQuietWindow(
    quietInput({ headObservedAt: '', headCommittedAt: at(2) }),
  );
  assert.equal(fallback.anchorAt, at(2));

  const invalid = evaluateReviewQuietWindow(
    quietInput({ headObservedAt: 'not-a-time', headCommittedAt: at(2) }),
  );
  assert.equal(invalid.anchorAt, null);
  assert.equal(invalid.quietUntil, null);
});

test('a window that cannot be placed fails closed instead of throwing', () => {
  for (const quietWindowMinutes of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
    1e10,
    1e12,
  ]) {
    const result = evaluateReviewQuietWindow(
      quietInput({ quietWindowMinutes, now: at(100_000) }),
    );
    assert.equal(result.outcome, 'WAIT', String(quietWindowMinutes));
    assert.equal(result.anchorAt, BASE, String(quietWindowMinutes));
    assert.equal(result.quietUntil, null, String(quietWindowMinutes));
  }
});

test('an unparseable now never reports an elapsed window', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({ quietWindowMinutes: 0, now: 'not-a-time' }),
  );
  assert.equal(result.outcome, 'WAIT');
});

test('anchorAt and quietUntil carry second precision, never milliseconds', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({ headObservedAt: '2026-12-21T00:00:00.123Z' }),
  );
  assert.equal(result.anchorAt, BASE);
  assert.equal(result.quietUntil, at(30));
});

test('a skipped head is SKIPPED even with an unresolved thread or an early-exit state', () => {
  assert.equal(
    evaluateReviewQuietWindow(
      quietInput({ skipHeadSha: HEAD, unresolvedThreadCount: 1 }),
    ).outcome,
    'SKIPPED',
  );
  assert.equal(
    evaluateReviewQuietWindow(
      quietInput({
        skipHeadSha: HEAD,
        reviews: [review(CODERABBIT, 5)],
        now: at(6),
      }),
    ).outcome,
    'SKIPPED',
  );
  assert.notEqual(
    evaluateReviewQuietWindow(quietInput({ skipHeadSha: OLDER })).outcome,
    'SKIPPED',
  );
});

test('missing reviewers are normalized, de-duplicated, and sorted', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      expectedReviewers: [
        'Copilot',
        COPILOT,
        'CodeRabbitAI[bot]',
        'coderabbitai',
      ],
      reviews: [review('zeta', 5)],
      now: at(6),
    }),
  );
  assert.deepEqual(result.missingReviewers, ['coderabbitai', 'copilot']);
  assert.deepEqual(result.reviewersOnHead, ['zeta']);
});

test('normalizeReviewerLogin maps Copilot logins to copilot and drops one trailing [bot]', () => {
  assert.equal(normalizeReviewerLogin('Copilot'), 'copilot');
  assert.equal(normalizeReviewerLogin(COPILOT), 'copilot');
  assert.equal(normalizeReviewerLogin('copilot'), 'copilot');
  assert.equal(normalizeReviewerLogin('CodeRabbitAI[bot]'), 'coderabbitai');
  assert.equal(normalizeReviewerLogin(''), '');
});

test('isCountedReview and isCountedComment tolerate a null body', () => {
  const nullBody = null as unknown as string;
  assert.equal(
    isCountedReview({ state: 'APPROVED', body: nullBody }, PREFIX),
    true,
  );
  assert.equal(
    isCountedReview({ state: 'COMMENTED', body: nullBody }, PREFIX),
    false,
  );
  assert.equal(isCountedComment({ body: nullBody }, PREFIX), true);
});
