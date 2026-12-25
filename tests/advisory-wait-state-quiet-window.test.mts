import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  resolveAdvisoryWaitPolicy,
  resolveReviewWaitPolicy,
} from '../src/scripts/advisory-wait-policy.mts';
import {
  type AdvisoryWaitStateReport,
  readAdvisoryWaitState,
  readReviewQuietWindow,
} from '../src/scripts/advisory-wait-state.mts';
import type {
  IddConfig,
  loadTrustedIddConfig,
} from '../src/scripts/idd-config.mts';
import {
  renderReviewAckMarker,
  renderReviewWaitSkipMarker,
} from '../src/scripts/marker-helpers.mts';
import {
  createFakeProviderAdapter,
  type FakeProviderFixture,
} from '../src/scripts/provider-adapter-fake.mts';
import type {
  ProviderComment,
  ProviderPort,
  ProviderReviewThreadWithComments,
} from '../src/scripts/provider-port.mts';
import { loadJson, validate } from '../src/scripts/validate-schemas.mts';

// Roadmap #5654 / issue #5663: `readAdvisoryWaitState` adds a `reviewWait`
// block under the `quiet-window` review policy and only then. Every case
// builds its port with the in-memory fake provider adapter and injects the
// policy config through `loadTrustedConfig` (issue #5753: the helper reads it
// at the pull request's base ref, never from the working tree), so no real
// `gh` call is made.

const advisoryWaitStateSchema = loadJson(
  'schemas/advisory-wait-state.schema.json',
);

const PR = 5663;
const SHA = 'a'.repeat(40);
const REVIEW_AT = '2026-12-23T00:00:00Z';
const ACK_AT = '2026-12-23T00:03:00Z';
/** Five minutes after the review: inside the default 30-minute window. */
const NOW = '2026-12-23T00:05:00Z';
const HEAD_OBSERVED_AT = '2026-12-22T23:50:00Z';
/** Earlier than the observed time, so swapping the two head times shows. */
const HEAD_COMMITTED_AT = '2026-12-22T23:40:00Z';

const INPUT = {
  prNumber: PR,
  owner: 'o',
  repo: 'r',
  trustedMarkerLogins: '',
  claimId: '',
  agentId: '',
  now: NOW,
  clock: () => Date.parse(NOW),
  readChangedFilesRecord: () => null,
};

/** One counted review by CodeRabbit on the head. */
const CODERABBIT_REVIEW = {
  state: 'COMMENTED',
  user: { login: 'coderabbitai[bot]' },
  submitted_at: REVIEW_AT,
  commit_id: SHA,
  body: 'Looks good to me.',
};

function fixture(overrides: Partial<FakeProviderFixture>): FakeProviderFixture {
  return {
    viewerLogin: 'idd-bot',
    changeRequestHeadShas: { [PR]: SHA },
    changeRequestHeadShaAndAuthor: {
      [PR]: { headSha: SHA, authorLogin: 'author', baseRefName: 'main' },
    },
    reviews: { [PR]: [CODERABBIT_REVIEW] },
    comments: { [PR]: [] },
    headObservedAtByChangeRequest: { [PR]: HEAD_OBSERVED_AT },
    reviewsWithHeadCommitDate: {
      [PR]: { reviews: [], headCommittedAt: HEAD_OBSERVED_AT },
    },
    reviewThreadsWithComments: { [PR]: [] },
    requestedReviewerLoginsGraphql: { [PR]: [] },
    requestedReviewerLogins: { [PR]: [] },
    ...overrides,
  };
}

/** Run `run` in an empty directory whose policy config file holds `config`. */
function withConfigCwd<T>(config: Record<string, unknown>, run: () => T): T {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'idd-aw-quiet-window-'));
  mkdirSync(join(dir, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(dir, '.github', 'idd', 'config.json'),
    JSON.stringify(config),
  );
  process.chdir(dir);
  try {
    return run();
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A loader that returns `config` whatever the arguments. */
function loaderOf(config: Record<string, unknown> | null) {
  return (() => config) as typeof loadTrustedIddConfig;
}

function readReport(
  config: Record<string, unknown>,
  overrides: Partial<FakeProviderFixture> = {},
  input: typeof INPUT = INPUT,
): AdvisoryWaitStateReport {
  return readAdvisoryWaitState(createFakeProviderAdapter(fixture(overrides)), {
    ...input,
    loadTrustedConfig: loaderOf(config),
  });
}

const QUIET_WINDOW = { reviewPolicy: 'quiet-window' };

/** The comment a trusted (or not) author leaves as `review-ack: <agent> <head> <time>`. */
function ackComment(authorLogin: string): ProviderComment {
  return {
    id: 1,
    body: renderReviewAckMarker({
      agentId: 'claude-5663',
      headSha: SHA,
      timestamp: ACK_AT,
    }),
    createdAt: ACK_AT,
    updatedAt: ACK_AT,
    authorLogin,
    lastEditedAt: null,
  };
}

/** A port that records the name of every method called on it, in order. */
function recordingPort(overrides: Partial<FakeProviderFixture> = {}): {
  port: ProviderPort;
  calls: string[];
} {
  const calls: string[] = [];
  const inner = createFakeProviderAdapter(fixture(overrides));
  const port: ProviderPort = new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(String(property));
        return value.apply(target, args);
      };
    },
  });
  return { port, calls };
}

test('under copilot-advisory the report has no reviewWait key and makes no extra read', () => {
  const { port, calls } = recordingPort();
  const report = readAdvisoryWaitState(port, {
    ...INPUT,
    loadTrustedConfig: loaderOf({ reviewPolicy: 'copilot-advisory' }),
  });
  // Positive control: the recorder sees the reads the helper does make.
  assert.ok(calls.includes('listReviews'));
  assert.equal('reviewWait' in report, false);
  assert.deepEqual(validate(report, advisoryWaitStateSchema), []);
  // These three reads exist only on the quiet-window path. The requested
  // reviewers' GraphQL read is not listed: the existing path makes it too.
  for (const onlyForQuietWindow of [
    'listChangeRequestReviewThreadsWithComments',
    'getChangeRequestHeadObservedAt',
    'getChangeRequestReviewsWithHeadCommitDate',
  ]) {
    assert.equal(
      calls.includes(onlyForQuietWindow),
      false,
      `${onlyForQuietWindow} must not be read`,
    );
  }
});

test('under quiet-window one counted review on the head with nothing pending ends the wait early', () => {
  const report = readReport(QUIET_WINDOW);
  assert.ok(report.reviewWait);
  assert.equal(report.reviewWait.outcome, 'EARLY_EXIT');
  assert.deepEqual(report.reviewWait.reviewersOnHead, ['coderabbitai']);
  assert.deepEqual(report.reviewWait.missingReviewers, []);
  assert.equal(report.reviewWait.pendingRequestCount, 0);
  assert.equal(report.reviewWait.unresolvedThreadCount, 0);
  assert.equal(report.reviewWait.anchorAt, REVIEW_AT);
  assert.equal(
    report.reviewWait.quietWindowMinutes,
    resolveReviewWaitPolicy({}).quietWindowMinutes,
  );
  assert.deepEqual(
    Object.keys(report.reviewWait).sort(),
    [
      'anchorAt',
      'expectedReviewers',
      'missingReviewers',
      'outcome',
      'pendingRequestCount',
      'quietUntil',
      'quietWindowMinutes',
      'requestReviewers',
      'reviewersOnHead',
      'unresolvedThreadCount',
    ].sort(),
  );
  assert.deepEqual(validate(report, advisoryWaitStateSchema), []);
});

test('a trusted review-ack comment leaves the anchor unchanged, an untrusted one moves it', () => {
  const trusted = readReport(QUIET_WINDOW, {
    comments: { [PR]: [ackComment('idd-bot')] },
  });
  assert.equal(trusted.reviewWait?.anchorAt, REVIEW_AT);

  const untrusted = readReport(QUIET_WINDOW, {
    comments: { [PR]: [ackComment('someone-else')] },
  });
  assert.equal(untrusted.reviewWait?.anchorAt, ACK_AT);
});

test('unresolved threads count, whether unresolved or unknown, and hold the wait open', () => {
  const thread = (
    id: string,
    isResolved: boolean | null,
  ): ProviderReviewThreadWithComments => ({
    id,
    isResolved,
    comments: [
      {
        body: 'Please check this.',
        createdAt: REVIEW_AT,
        updatedAt: REVIEW_AT,
        authorLogin: 'coderabbitai[bot]',
      },
    ],
  });
  const report = readReport(QUIET_WINDOW, {
    reviewThreadsWithComments: {
      [PR]: [thread('t1', true), thread('t2', false), thread('t3', null)],
    },
  });
  assert.equal(report.reviewWait?.unresolvedThreadCount, 2);
  assert.equal(report.reviewWait?.outcome, 'WAIT');
});

test('without a GraphQL answer a non-empty REST list is a lower bound for the pending count', () => {
  const report = readReport(QUIET_WINDOW, {
    requestedReviewerLoginsGraphql: {},
    requestedReviewerLogins: { [PR]: ['octocat'] },
  });
  assert.equal(report.reviewWait?.pendingRequestCount, 1);
  assert.notEqual(report.reviewWait?.outcome, 'EARLY_EXIT');
  assert.deepEqual(validate(report, advisoryWaitStateSchema), []);
});

test('without a GraphQL answer an empty REST list leaves the pending count unknown', () => {
  const report = readReport(QUIET_WINDOW, {
    requestedReviewerLoginsGraphql: {},
    requestedReviewerLogins: { [PR]: [] },
  });
  assert.equal(report.reviewWait?.pendingRequestCount, null);
  assert.notEqual(report.reviewWait?.outcome, 'EARLY_EXIT');
  assert.deepEqual(validate(report, advisoryWaitStateSchema), []);
});

test('with no reviews the head time is the anchor: observed first, committed as the fallback', () => {
  const noReviews = { reviews: { [PR]: [] } };
  const headTimes = (headCommittedAt: string) => ({
    reviewsWithHeadCommitDate: { [PR]: { reviews: [], headCommittedAt } },
  });

  const observed = readReport(QUIET_WINDOW, {
    ...noReviews,
    ...headTimes(HEAD_COMMITTED_AT),
  });
  assert.equal(observed.reviewWait?.anchorAt, HEAD_OBSERVED_AT);

  const committed = readReport(QUIET_WINDOW, {
    ...noReviews,
    ...headTimes(HEAD_COMMITTED_AT),
    headObservedAtByChangeRequest: { [PR]: '' },
  });
  assert.equal(committed.reviewWait?.anchorAt, HEAD_COMMITTED_AT);

  // The fake throws when the commit-date entry is missing; the read must
  // survive that and fall back to the observed time.
  const missing = readReport(QUIET_WINDOW, {
    ...noReviews,
    reviewsWithHeadCommitDate: {},
  });
  assert.equal(missing.reviewWait?.anchorAt, HEAD_OBSERVED_AT);
});

test('configured reviewWait values reach the report and the missing-reviewers evidence', () => {
  const report = readReport({
    reviewPolicy: 'quiet-window',
    reviewWait: {
      quietWindow: 'PT10M',
      requestReviewers: ['coderabbitai[bot]'],
      expectedReviewers: ['coderabbitai[bot]', 'chatgpt-codex-connector[bot]'],
    },
  });
  assert.ok(report.reviewWait);
  assert.equal(report.reviewWait.quietWindowMinutes, 10);
  assert.deepEqual(report.reviewWait.requestReviewers, ['coderabbitai[bot]']);
  assert.deepEqual(report.reviewWait.expectedReviewers, [
    'coderabbitai[bot]',
    'chatgpt-codex-connector[bot]',
  ]);
  assert.equal(report.reviewWait.quietUntil, '2026-12-23T00:10:00Z');
  assert.deepEqual(report.reviewWait.missingReviewers, [
    'chatgpt-codex-connector',
  ]);
  assert.notEqual(report.reviewWait.outcome, 'EARLY_EXIT');
});

test('a custom markerPrefix makes comments carrying its marker uncounted', () => {
  const marked: ProviderComment = {
    id: 2,
    body: '<!-- acme-note -->',
    createdAt: ACK_AT,
    updatedAt: ACK_AT,
    authorLogin: 'someone-else',
    lastEditedAt: null,
  };
  const comments = { comments: { [PR]: [marked] } };
  const withDefaultPrefix = readReport(QUIET_WINDOW, comments);
  assert.equal(withDefaultPrefix.reviewWait?.anchorAt, ACK_AT);
  const withCustomPrefix = readReport(
    { ...QUIET_WINDOW, markerPrefix: 'acme' },
    comments,
  );
  assert.equal(withCustomPrefix.reviewWait?.anchorAt, REVIEW_AT);
});

test('a GraphQL answer wins over the REST list for the pending count', () => {
  const report = readReport(QUIET_WINDOW, {
    requestedReviewerLoginsGraphql: { [PR]: [] },
    requestedReviewerLogins: { [PR]: ['octocat'] },
  });
  assert.equal(report.reviewWait?.pendingRequestCount, 0);
  assert.equal(report.reviewWait?.outcome, 'EARLY_EXIT');
});

test('the wait is judged at the instant the report itself carries', () => {
  // `now` is sampled late from `clock`. The clock reads inside the window
  // while the real time is long past it, so a fresh clock read would end it.
  const report = readReport(
    QUIET_WINDOW,
    {
      requestedReviewerLoginsGraphql: {},
      requestedReviewerLogins: { [PR]: ['octocat'] },
    },
    { ...INPUT, now: '', clock: () => Date.parse(NOW) },
  );
  assert.equal(report.now, NOW);
  assert.equal(report.reviewWait?.quietUntil, '2026-12-23T00:30:00Z');
  assert.equal(report.reviewWait?.outcome, 'WAIT');
});

test('thread comments move the anchor unless they carry the review-reply stamp', () => {
  const threadWith = (body: string): ProviderReviewThreadWithComments => ({
    id: 't1',
    isResolved: true,
    comments: [
      {
        body,
        createdAt: ACK_AT,
        updatedAt: ACK_AT,
        authorLogin: 'coderabbitai[bot]',
      },
    ],
  });
  const plain = readReport(QUIET_WINDOW, {
    reviewThreadsWithComments: { [PR]: [threadWith('Please check this.')] },
  });
  assert.equal(plain.reviewWait?.anchorAt, ACK_AT);
  const stamped = readReport(QUIET_WINDOW, {
    reviewThreadsWithComments: {
      [PR]: [threadWith('Fixed.\n\n<!-- idd-skill-review-reply -->')],
    },
  });
  assert.equal(stamped.reviewWait?.anchorAt, REVIEW_AT);
});

test('a review on an older commit does not count for the head', () => {
  const report = readReport(QUIET_WINDOW, {
    reviews: { [PR]: [{ ...CODERABBIT_REVIEW, commit_id: 'b'.repeat(40) }] },
  });
  assert.deepEqual(report.reviewWait?.reviewersOnHead, []);
  assert.deepEqual(report.reviewWait?.missingReviewers, ['coderabbitai']);
  assert.notEqual(report.reviewWait?.outcome, 'EARLY_EXIT');
});

test('the pending requests are read before the reviews, threads and comments', () => {
  const { port, calls } = recordingPort();
  readReviewQuietWindow(port, {
    owner: 'o',
    repo: 'r',
    prNumber: PR,
    headSha: SHA,
    config: QUIET_WINDOW,
    trustedMarkerLogins: [],
    skipHeadSha: null,
    now: NOW,
  });
  const pending = calls.indexOf(
    'getChangeRequestRequestedReviewerLoginsGraphql',
  );
  assert.ok(pending >= 0);
  for (const later of [
    'listReviews',
    'listChangeRequestReviewThreadsWithComments',
    'listWorkItemComments',
  ]) {
    const at = calls.indexOf(later);
    assert.ok(at > pending, `${later} must be read after the pending requests`);
  }
});

test('the reviewWait block is assignable to the record the merge reducer takes', () => {
  const report = readReport(QUIET_WINDOW);
  // A compile-time guard: a block typed through an interface would not assign
  // here (TS2322), and the merge reducer's `reviewWait` option is this record.
  const asRecord: Record<string, unknown> | undefined = report.reviewWait;
  assert.equal(Object.keys(asRecord ?? {}).length, 10);
});

/** The `review-wait-skip:` comment that a trusted (or not) author leaves. */
function skipComment(
  overrides: Partial<ProviderComment> & { headSha?: string } = {},
): ProviderComment {
  const { headSha = SHA, ...rest } = overrides;
  return {
    id: 2,
    body: renderReviewWaitSkipMarker({
      agentId: 'claude-5665',
      headSha,
      timestamp: ACK_AT,
    }),
    createdAt: ACK_AT,
    updatedAt: ACK_AT,
    authorLogin: 'idd-bot',
    lastEditedAt: null,
    ...rest,
  };
}

test('a trusted, unedited skip comment naming the head gives SKIPPED', () => {
  // No review, so without the comment the wait goes on.
  const noReviews = { reviews: { [PR]: [] } };
  const waiting = readReport(QUIET_WINDOW, noReviews);
  assert.equal(waiting.reviewWait?.outcome, 'WAIT');
  const skipped = readReport(QUIET_WINDOW, {
    ...noReviews,
    comments: { [PR]: [skipComment()] },
  });
  assert.equal(skipped.reviewWait?.outcome, 'SKIPPED');
  assert.deepEqual(validate(skipped, advisoryWaitStateSchema), []);
});

test('a skip comment for another head, by an untrusted author, or edited leaves the wait in force', () => {
  const cases: [string, ProviderComment][] = [
    ['another head', skipComment({ headSha: 'b'.repeat(40) })],
    ['an untrusted author', skipComment({ authorLogin: 'stranger' })],
    [
      'an edited comment',
      skipComment({ lastEditedAt: '2026-12-23T00:04:00Z' }),
    ],
  ];
  for (const [name, comment] of cases) {
    const report = readReport(QUIET_WINDOW, {
      reviews: { [PR]: [] },
      comments: { [PR]: [comment] },
    });
    assert.equal(report.reviewWait?.outcome, 'WAIT', name);
  }
});

// Issue #5753: the policy comes from the pull request's base ref, loaded once
// per read, and never from the working tree.

/** A loader that records every argument list it receives. */
function recordingLoader(result: Record<string, unknown> | null | Error): {
  load: typeof loadTrustedIddConfig;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const load = ((...args: unknown[]) => {
    calls.push(args);
    if (result instanceof Error) throw result;
    return result as IddConfig | null;
  }) as typeof loadTrustedIddConfig;
  return { load, calls };
}

/** The config the working tree holds: it must never reach a report. */
const WORKING_TREE_CONFIG = {
  reviewPolicy: 'quiet-window',
  reviewWait: { quietWindow: 'PT1M' },
  trustedMarkerActors: ['working-tree-actor'],
  advisoryWait: { requestCap: 7 },
};

test('the report follows the loader, not the working tree, for the quiet window and the trusted actors', () => {
  const { load, calls } = recordingLoader({
    reviewPolicy: 'quiet-window',
    reviewWait: { quietWindow: 'PT45M' },
    trustedMarkerActors: ['loader-actor'],
  });
  const report = withConfigCwd(WORKING_TREE_CONFIG, () =>
    readAdvisoryWaitState(
      createFakeProviderAdapter(
        fixture({ comments: { [PR]: [ackComment('loader-actor')] } }),
      ),
      { ...INPUT, loadTrustedConfig: load },
    ),
  );
  // The window is the loader's PT45M, not the working tree's PT1M.
  assert.equal(report.reviewWait?.quietWindowMinutes, 45);
  // The ack by the loader's actor is trusted, so it leaves the anchor on the
  // review; a working-tree read would leave that actor untrusted and move it.
  assert.equal(report.reviewWait?.anchorAt, REVIEW_AT);
  assert.deepEqual(calls, [['o', 'r', 'main']]);
});

test('a loader that returns null gives the distributed defaults, not the working tree', () => {
  const { load, calls } = recordingLoader(null);
  const report = withConfigCwd(WORKING_TREE_CONFIG, () =>
    readAdvisoryWaitState(createFakeProviderAdapter(fixture({})), {
      ...INPUT,
      loadTrustedConfig: load,
    }),
  );
  // The default policy is copilot-advisory, so there is no `reviewWait` key,
  // and `requestCap` is the default, not the working tree's 7.
  assert.equal('reviewWait' in report, false);
  assert.equal(report.requestCap, resolveAdvisoryWaitPolicy({}).requestCap);
  assert.notEqual(report.requestCap, 7);
  assert.deepEqual(calls, [['o', 'r', 'main']]);
});

test('a loader that throws fails the read and no report carries the working-tree values', () => {
  const { load, calls } = recordingLoader(
    new Error('cannot confirm .github/idd/config.json at main'),
  );
  assert.throws(
    () =>
      withConfigCwd(WORKING_TREE_CONFIG, () =>
        readAdvisoryWaitState(createFakeProviderAdapter(fixture({})), {
          ...INPUT,
          loadTrustedConfig: load,
        }),
      ),
    /cannot confirm \.github\/idd\/config\.json at main/,
  );
  assert.deepEqual(calls, [['o', 'r', 'main']]);
});

test('the ref is the base ref, then the default branch, and both empty is an error', () => {
  const refFor = (
    baseRefName: string,
    repositoryDefaultBranch: string | null,
  ) => {
    const { load, calls } = recordingLoader(null);
    readAdvisoryWaitState(
      createFakeProviderAdapter({
        ...fixture({}),
        changeRequestHeadShaAndAuthor: {
          [PR]: { headSha: SHA, authorLogin: 'author', baseRefName },
        },
        repositoryDefaultBranch,
      }),
      { ...INPUT, loadTrustedConfig: load },
    );
    return calls;
  };
  assert.deepEqual(refFor('release/1', 'trunk'), [['o', 'r', 'release/1']]);
  assert.deepEqual(refFor('', 'trunk'), [['o', 'r', 'trunk']]);
  assert.throws(
    () => refFor('', null),
    /cannot resolve a trusted ref for \.github\/idd\/config\.json: PR #5663 has no baseRefName and the repository's live default branch could not be determined/,
  );
});
