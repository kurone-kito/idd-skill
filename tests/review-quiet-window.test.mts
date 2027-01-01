import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReviewQuietWindowInput } from '../src/scripts/protocol-helpers.mts';
import {
  appendReviewReplyStamp,
  evaluateReviewQuietWindow,
  isAdvisoryNonReviewNotice,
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
/** A real Copilot review starts with this marker; a plain body is a notice. */
const OVERVIEW_MARKER = '<!-- ccr-overview-v2 -->';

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
  body: `${OVERVIEW_MARKER}\n\nLooks fine.`,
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
    assert.equal(
      isCountedReview(
        { authorLogin: CODERABBIT, state: 'COMMENTED', body },
        PREFIX,
      ),
      false,
    );
    assert.equal(isCountedComment({ body }, PREFIX), false);
  }
  assert.equal(
    isCountedReview(
      { authorLogin: CODERABBIT, state: 'COMMENTED', body: 'A real finding.' },
      PREFIX,
    ),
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
    isCountedReview(
      { authorLogin: CODERABBIT, state: 'COMMENTED', body: ' \n\t ' },
      PREFIX,
    ),
    false,
  );
  assert.equal(
    isCountedReview(
      { authorLogin: CODERABBIT, state: 'APPROVED', body: ' \n ' },
      PREFIX,
    ),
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
    isCountedReview(
      { authorLogin: CODERABBIT, state: 'APPROVED', body: nullBody },
      PREFIX,
    ),
    true,
  );
  assert.equal(
    isCountedReview(
      { authorLogin: CODERABBIT, state: 'COMMENTED', body: nullBody },
      PREFIX,
    ),
    false,
  );
  assert.equal(isCountedComment({ body: nullBody }, PREFIX), true);
});

// Real Copilot review bodies (#6086): the error notice is review 6228730818 on
// PR #5571, the no-reviewable-files notice is review 6218543082 on PR #5540,
// and the decline sentence followed by a thread list is review 5604002464 on
// PR #4604.
const COPILOT_ERROR_BODY =
  'Copilot encountered an error and was unable to review this pull request. You can try again by re-requesting a review.';
const COPILOT_NO_FILES_SENTENCE =
  "Copilot wasn't able to review any files in this pull request. Check if the **Files changed** in this pull request are included in [default exclusions](https://docs.github.com/en/copilot/reference/review-excluded-files).";
const COPILOT_NO_FILES_BODY = `${COPILOT_NO_FILES_SENTENCE}\n\n\n\n`;
const COPILOT_NO_FILES_WITH_THREADS_BODY = [
  "Copilot wasn't able to review any files in this pull request. Check if the **Files changed** in this pull request are included in [default exclusions](https://docs.github.com/en/copilot/reference/review-excluded-files).",
  '',
  '',
  '<details>',
  '<summary>Resolved since last review (4)</summary>',
  '',
  '* ✅ [src/scripts/suitability-triage.mts#L2860](https://github.com/kurone-kito/idd-skill/pull/4604#discussion_r4338741759) — Resolved by @&ZeroWidthSpace;kurone-kito - This line-local check does not detect that the directive is inside a raw HTML block. For example,…',
  '* ✅ [src/scripts/suitability-triage.mts#L1105](https://github.com/kurone-kito/idd-skill/pull/4604#discussion_r4338741691) — Resolved by @&ZeroWidthSpace;kurone-kito - The fail-closed assignment scan does not recognize common ownership verbs such as `The coding agent…',
  '* ✅ [scripts/suitability-triage.mjs#L2453](https://github.com/kurone-kito/idd-skill/pull/4604#discussion_r4338741617) — Resolved by @&ZeroWidthSpace;kurone-kito - This line-local check does not detect that the directive is inside a raw HTML block. For example,…',
  '* ✅ [scripts/suitability-triage.mjs#L907](https://github.com/kurone-kito/idd-skill/pull/4604#discussion_r4338741536) — Resolved by @&ZeroWidthSpace;kurone-kito - The generated assignment scan omits common ownership verbs such as `The coding agent oversees this…',
  '</details>',
  '',
  '',
].join('\n');
// The shape of reviews 5787644532 on PR #5047 and 5817449220 on PR #5120.
const COPILOT_NOTE_BODY = [
  '> [!NOTE]',
  '> Copilot was unable to run its full agentic suite in this review.',
  '',
  OVERVIEW_MARKER,
  '',
  '## Copilot review overview',
  '',
  'One open issue.',
].join('\n');
const CODERABBIT_RATE_LIMIT_BODY =
  '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> Rate limit exceeded.';

const counted = (authorLogin: string, state: string, body: string): boolean =>
  isCountedReview({ authorLogin, state, body }, PREFIX);

test('a Copilot notice that a review could not run is not a counted review (#6086)', () => {
  for (const login of [COPILOT, 'Copilot', 'copilot']) {
    for (const body of [
      COPILOT_ERROR_BODY,
      COPILOT_NO_FILES_BODY,
      COPILOT_NO_FILES_WITH_THREADS_BODY,
    ]) {
      assert.equal(counted(login, 'COMMENTED', body), false);
    }
  }
});

test('a CodeRabbit notice is not a counted review but a CodeRabbit finding is (#6086)', () => {
  assert.equal(
    counted(CODERABBIT, 'COMMENTED', CODERABBIT_RATE_LIMIT_BODY),
    false,
  );
  assert.equal(counted(CODERABBIT, 'COMMENTED', 'An ordinary finding.'), true);
});

test('a human review that quotes a notice heading still counts (#6086)', () => {
  const body =
    'The bot answered like this.\n\n> ## Review limit reached\n\nThat is why I looked myself.';
  // Without the login gate this body would be dropped.
  assert.equal(isAdvisoryNonReviewNotice(body), true);
  assert.equal(counted('human-reviewer', 'COMMENTED', body), true);
});

test('a real Copilot review counts, whatever precedes its marker (#6086)', () => {
  assert.equal(
    counted(COPILOT, 'COMMENTED', `${OVERVIEW_MARKER}\n\nLooks fine.`),
    true,
  );
  assert.equal(counted(COPILOT, 'COMMENTED', COPILOT_NOTE_BODY), true);
  // A legacy overview has no marker, and stays counted.
  assert.equal(
    counted(
      COPILOT,
      'COMMENTED',
      '## Pull request overview\n\nCopilot reviewed 3 of 3 files.',
    ),
    true,
  );
});

test('a marker inside a code fence or an inline span does not make a Copilot body a review (#6086)', () => {
  assert.equal(
    counted(
      COPILOT,
      'COMMENTED',
      `Some prose.\n\n\`\`\`\n${OVERVIEW_MARKER}\n\`\`\`\n`,
    ),
    false,
  );
  // An inline span can wrap a line, so the raw body has a line that starts
  // with the marker; only the code-stripped body shows it is quoted.
  const wrapped = `Quoting \`the marker on\n${OVERVIEW_MARKER}\` inline.`;
  assert.equal(/^<!--\s*ccr-overview-v2\s*-->/im.test(wrapped), true);
  assert.equal(counted(COPILOT, 'COMMENTED', wrapped), false);
});

test('a review that quotes a notice inside code still counts (#6086)', () => {
  const quotedMarker =
    '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->';
  const inlineQuote = `${OVERVIEW_MARKER}\n\nThe fixture \`${quotedMarker}\` is not anchored.`;
  const fencedMarker = `**Actionable comments posted: 1**\n\n\`\`\`\n${quotedMarker}\n\`\`\`\n`;
  const fencedHeading =
    '**Actionable comments posted: 1**\n\n```\n## Review limit reached\n```\n';
  // The raw bodies match the notice test; only the code-stripped text does not.
  for (const body of [inlineQuote, fencedMarker, fencedHeading]) {
    assert.equal(isAdvisoryNonReviewNotice(body), true);
  }
  assert.equal(counted(COPILOT, 'COMMENTED', inlineQuote), true);
  assert.equal(counted(CODERABBIT, 'COMMENTED', fencedMarker), true);
  assert.equal(counted(CODERABBIT, 'COMMENTED', fencedHeading), true);
  // A real notice, with its marker outside code, is still skipped.
  assert.equal(
    counted(CODERABBIT, 'COMMENTED', CODERABBIT_RATE_LIMIT_BODY),
    false,
  );
});

test('a whole-body acknowledgement notice is skipped even with inline code in it (#6086)', () => {
  const alreadyReviewed =
    '<!-- This is an auto-generated reply by CodeRabbit -->\n' +
    '<!-- CodeRabbit review command invocation: v2:abc123 -->\n' +
    '<details>\n<summary>⚠️ Action not completed</summary>\n\n' +
    'Already reviewed the last commit. Use `@coderabbitai full review` to rerun a\n' +
    'review of the entire changeset.\n\n' +
    '> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.\n' +
    'This command is applicable only when automatic reviews are paused.\n\n</details>';
  const rateLimited =
    '<!-- This is an auto-generated reply by CodeRabbit -->\n' +
    '<!-- CodeRabbit review command invocation: v2:def456 -->\n' +
    'Sure, taking a look at this now.\n\n' +
    '<details>\n<summary>⚠️ Action not completed</summary>\n\n' +
    'Review rate limited.\n\n' +
    '> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.\n' +
    'This command is applicable only when automatic reviews are paused.\n\n</details>';
  for (const body of [alreadyReviewed, rateLimited]) {
    assert.equal(isAdvisoryNonReviewNotice(body), true);
    assert.equal(counted(CODERABBIT, 'COMMENTED', body), false);
    assert.equal(counted('human-reviewer', 'COMMENTED', body), true);
  }
});

test('the notice rule covers every known review bot and every Copilot login form (#6086)', () => {
  const codexNotice =
    'You have reached your Codex usage limits for code reviews.';
  assert.equal(
    counted('chatgpt-codex-connector[bot]', 'COMMENTED', codexNotice),
    false,
  );
  assert.equal(counted('human-reviewer', 'COMMENTED', codexNotice), true);
  for (const login of [
    'copilot-pull-request-reviewer',
    'Copilot-Pull-Request-Reviewer[bot]',
  ]) {
    assert.equal(counted(login, 'COMMENTED', COPILOT_ERROR_BODY), false);
  }
});

test('only a COMMENTED review can be a notice, and a missing login is never a bot (#6086)', () => {
  assert.equal(counted(COPILOT, 'DISMISSED', COPILOT_ERROR_BODY), true);
  assert.equal(counted('', 'COMMENTED', COPILOT_ERROR_BODY), true);
  const noLogin = undefined as unknown as string;
  assert.equal(counted(noLogin, 'COMMENTED', COPILOT_ERROR_BODY), true);
});

test('an approval or a change request counts even when its body is a notice (#6086)', () => {
  for (const state of ['APPROVED', 'CHANGES_REQUESTED']) {
    assert.equal(counted(COPILOT, state, COPILOT_ERROR_BODY), true);
    assert.equal(counted(CODERABBIT, state, CODERABBIT_RATE_LIMIT_BODY), true);
  }
});

test('a non-Copilot login keeps a review whose body is the Copilot error sentence (#6086)', () => {
  assert.equal(
    counted('human-reviewer', 'COMMENTED', COPILOT_ERROR_BODY),
    true,
  );
  assert.equal(counted(CODERABBIT, 'COMMENTED', COPILOT_ERROR_BODY), true);
});

test('one notice on the head neither ends the wait early nor moves the anchor (#6086)', () => {
  const notice = review(COPILOT, 5, { body: COPILOT_ERROR_BODY });
  const waiting = evaluateReviewQuietWindow(
    quietInput({ reviews: [notice], now: at(10) }),
  );
  assert.equal(waiting.outcome, 'WAIT');
  assert.equal(waiting.anchorAt, BASE);
  assert.deepEqual(waiting.reviewersOnHead, []);

  const elapsed = evaluateReviewQuietWindow(
    quietInput({ reviews: [notice], now: at(31) }),
  );
  assert.equal(elapsed.outcome, 'QUIET_ELAPSED');

  const reviewed = evaluateReviewQuietWindow(
    quietInput({ reviews: [notice, review(CODERABBIT, 6)], now: at(10) }),
  );
  assert.equal(reviewed.outcome, 'EARLY_EXIT');
  assert.deepEqual(reviewed.reviewersOnHead, ['coderabbitai']);
});

test('a notice on an older commit does not make its author a missing reviewer (#6086)', () => {
  const result = evaluateReviewQuietWindow(
    quietInput({
      reviews: [
        review(CODERABBIT, 5),
        review(COPILOT, 3, { commitId: OLDER, body: COPILOT_NO_FILES_BODY }),
      ],
      now: at(6),
    }),
  );
  assert.equal(result.outcome, 'EARLY_EXIT');
  assert.deepEqual(result.missingReviewers, []);
});
