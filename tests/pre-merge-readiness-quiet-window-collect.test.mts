import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  renderReviewAckMarker,
  renderReviewWaitSkipMarker,
} from '../src/scripts/marker-helpers.mts';
import { collectPreMergeReadiness } from '../src/scripts/pre-merge-readiness.mts';
import {
  createFakeProviderAdapter,
  type FakeProviderFixture,
} from '../src/scripts/provider-adapter-fake.mts';
import type {
  ProviderComment,
  ProviderPort,
} from '../src/scripts/provider-port.mts';
import { loadJson, validate } from '../src/scripts/validate-schemas.mts';

// Roadmap #5654 / issue #5665: under the `quiet-window` review policy
// `collectPreMergeReadiness` fills the report's `reviewWait` block from
// `readReviewQuietWindow` (reading the trusted `review-wait-skip:` marker for
// `skipHeadSha`) and hands it to the reducer, which then replaces the four
// advisory-bot gates with `review-quiet-window`. Every case drives the
// collector in-process against the in-memory fake provider, so no `gh`
// process is spawned and no network is touched.

const preMergeReadinessSchema = loadJson(
  'schemas/pre-merge-readiness.schema.json',
);

const PR = 42;
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const HEAD_OBSERVED_AT = '2026-12-21T00:00:00Z';
const REVIEW_AT = '2026-12-21T00:05:00Z';
/** Ten minutes after the head was observed, inside the default 30-minute window. */
const NOW = '2026-12-21T00:10:00Z';
const COPILOT = 'copilot-pull-request-reviewer[bot]';

const CODERABBIT_REVIEW = {
  state: 'COMMENTED',
  user: { login: 'coderabbitai[bot]' },
  submitted_at: REVIEW_AT,
  commit_id: HEAD,
  body: 'Looks good',
};

const COPILOT_REVIEW = {
  state: 'COMMENTED',
  user: { login: COPILOT },
  submitted_at: REVIEW_AT,
  commit_id: HEAD,
  body: 'Reviewed',
};

function snapshot() {
  return {
    headSha: HEAD,
    baseRefName: 'main',
    url: `https://github.com/o/r/pull/${PR}`,
    authorLogin: 'author-user',
    reviewDecision: null,
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'lint',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-12-21T00:01:00Z',
        workflowName: 'CI',
      },
    ],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    closingIssuesReferences: [],
  };
}

function fixture(overrides: Partial<FakeProviderFixture>): FakeProviderFixture {
  return {
    viewerLogin: 'idd-bot',
    changeRequestReadinessSnapshots: { [PR]: snapshot() },
    reviews: { [PR]: [] },
    comments: { [PR]: [] },
    reviewThreadsWithComments: { [PR]: [] },
    requestedReviewerLoginsGraphql: { [PR]: [] },
    requestedReviewerLogins: { [PR]: [] },
    headObservedAtByChangeRequest: { [PR]: HEAD_OBSERVED_AT },
    reviewsWithHeadCommitDate: {
      [PR]: { reviews: [], headCommittedAt: HEAD_OBSERVED_AT },
    },
    ...overrides,
  };
}

/** The `review-wait-skip:` comment that a trusted (or not) author leaves. */
function skipComment(
  overrides: Partial<ProviderComment> & { headSha?: string } = {},
): ProviderComment {
  const { headSha = HEAD, ...rest } = overrides;
  return {
    id: 7,
    body: renderReviewWaitSkipMarker({
      agentId: 'claude-5665',
      headSha,
      timestamp: '2026-12-21T00:06:00Z',
    }),
    createdAt: '2026-12-21T00:06:00Z',
    updatedAt: '2026-12-21T00:06:00Z',
    authorLogin: 'idd-bot',
    lastEditedAt: null,
    ...rest,
  };
}

type Report = Record<string, unknown> & {
  blockers: { gate: string; detail?: string }[];
  reviewWait?: Record<string, unknown>;
};

/**
 * Run `collectPreMergeReadiness` in an empty directory (so no real policy
 * file is read) with `config` as the trusted-ref policy. A `port` that the
 * caller built overrides the default fake, so a case can wrap it.
 */
function collect(
  config: Record<string, unknown> | null,
  overrides: Partial<FakeProviderFixture> = {},
  port: ProviderPort = createFakeProviderAdapter(fixture(overrides)),
): Report {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'idd-pre-merge-quiet-window-'));
  process.chdir(dir);
  try {
    const report = collectPreMergeReadiness(
      [
        '--pr',
        String(PR),
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        NOW,
      ],
      () => port,
      // The trusted-ref config read, stubbed so no gh process is spawned.
      () => config as never,
      undefined,
      undefined,
      // The changed-files reader would otherwise call the real gh.
      () => null,
    ) as unknown as Report;
    assert.deepEqual(
      validate(report, preMergeReadinessSchema),
      [],
      'the report must match its schema',
    );
    return report;
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
}

const QUIET_WINDOW = { reviewPolicy: 'quiet-window' };
const gates = (report: Report) => report.blockers.map((b) => b.gate);
const LEGACY_GATES = [
  'advisory-wait',
  'secondary-quiet-window',
  'copilot-terminal-unavailable',
  'stale-request-recovery',
];

test('quiet-window: one counted review on the head with nothing pending exits the wait early', () => {
  const report = collect(QUIET_WINDOW, {
    reviews: { [PR]: [CODERABBIT_REVIEW] },
  });
  assert.equal(report.reviewWait?.outcome, 'EARLY_EXIT');
  assert.ok(
    !gates(report).includes('review-quiet-window'),
    String(gates(report)),
  );
  for (const legacy of LEGACY_GATES) {
    assert.ok(!gates(report).includes(legacy), `${legacy} must not block`);
  }
});

test('quiet-window: with no review activity the wait goes on and blocks the merge', () => {
  const report = collect(QUIET_WINDOW);
  assert.equal(report.reviewWait?.outcome, 'WAIT');
  assert.ok(
    gates(report).includes('review-quiet-window'),
    String(gates(report)),
  );
});

test('quiet-window: a trusted, unedited skip comment naming the head ends the wait', () => {
  const report = collect(QUIET_WINDOW, {
    comments: { [PR]: [skipComment()] },
  });
  assert.equal(report.reviewWait?.outcome, 'SKIPPED');
  assert.ok(
    !gates(report).includes('review-quiet-window'),
    String(gates(report)),
  );
});

test('quiet-window: a skip comment that fails any trust test leaves the wait in force', () => {
  const cases: [string, ProviderComment][] = [
    ['another head', skipComment({ headSha: OTHER_HEAD })],
    ['an untrusted author', skipComment({ authorLogin: 'stranger' })],
    [
      'an edited comment',
      skipComment({ lastEditedAt: '2026-12-21T00:07:00Z' }),
    ],
  ];
  for (const [name, comment] of cases) {
    const report = collect(QUIET_WINDOW, { comments: { [PR]: [comment] } });
    assert.equal(report.reviewWait?.outcome, 'WAIT', name);
    assert.ok(gates(report).includes('review-quiet-window'), name);
  }
});

test('quiet-window replaces the advisory-bot gates that copilot-advisory raises', () => {
  // The plain fixture raises no legacy gate under either policy, so this case
  // makes them fire: a Copilot review while a Copilot request is still open.
  const pending = {
    reviews: { [PR]: [COPILOT_REVIEW] },
    requestedReviewerLogins: { [PR]: [COPILOT] },
    requestedReviewerLoginsGraphql: { [PR]: [COPILOT] },
  };
  const legacy = collect({ reviewPolicy: 'copilot-advisory' }, pending);
  assert.ok(
    gates(legacy).includes('advisory-wait'),
    `the control must raise advisory-wait, got ${gates(legacy)}`,
  );
  const quiet = collect(QUIET_WINDOW, pending);
  assert.ok(!gates(quiet).includes('advisory-wait'), String(gates(quiet)));
  assert.ok(gates(quiet).includes('review-quiet-window'), String(gates(quiet)));
  assert.equal(quiet.reviewWait?.outcome, 'WAIT');
  assert.equal(quiet.reviewWait?.pendingRequestCount, 1);
});

test('quiet-window: the collector passes the trusted config and the trusted logins to the helper', () => {
  // A five-minute window, ten minutes after the head was observed. A review-ack
  // comment from a trusted author is uncounted, so the anchor stays at the head
  // time and the window has run out; the same comment from a stranger counts as
  // review activity at 00:08, so the window is still open. Passing a null
  // config would give a 30-minute window, and an empty trusted list would count
  // the viewer's own comment, so either mistake changes the outcome.
  const ack = (authorLogin: string): ProviderComment => ({
    id: 8,
    body: renderReviewAckMarker({
      agentId: 'claude-5665',
      headSha: HEAD,
      timestamp: '2026-12-21T00:08:00Z',
    }),
    createdAt: '2026-12-21T00:08:00Z',
    updatedAt: '2026-12-21T00:08:00Z',
    authorLogin,
    lastEditedAt: null,
  });
  const config = { ...QUIET_WINDOW, reviewWait: { quietWindow: 'PT5M' } };
  const trusted = collect(config, { comments: { [PR]: [ack('idd-bot')] } });
  assert.equal(trusted.reviewWait?.outcome, 'QUIET_ELAPSED');
  assert.equal(trusted.reviewWait?.quietWindowMinutes, 5);
  const stranger = collect(config, { comments: { [PR]: [ack('stranger')] } });
  assert.equal(stranger.reviewWait?.outcome, 'WAIT');
});

/** A port that counts every method call made on it. */
function countingPort(overrides: Partial<FakeProviderFixture>): {
  port: ProviderPort;
  counts: Map<string, number>;
} {
  const counts = new Map<string, number>();
  const inner = createFakeProviderAdapter(fixture(overrides));
  const port: ProviderPort = new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        counts.set(String(property), (counts.get(String(property)) ?? 0) + 1);
        return value.apply(target, args);
      };
    },
  });
  return { port, counts };
}

test('without quiet-window the report has no reviewWait and the port sees no extra read', () => {
  // The collector already makes these six reads under every policy; the
  // quiet-window helper makes each of them once more.
  const reads = [
    'listReviews',
    'listChangeRequestReviewThreadsWithComments',
    'listWorkItemComments',
    'getChangeRequestRequestedReviewerLoginsGraphql',
    'getChangeRequestHeadObservedAt',
    'getChangeRequestReviewsWithHeadCommitDate',
  ];
  const run = (config: Record<string, unknown> | null) => {
    const { port, counts } = countingPort({});
    const report = collect(config, {}, port);
    return { report, counts };
  };
  const baseline = run(null);
  const advisory = run({ reviewPolicy: 'copilot-advisory' });
  const quiet = run(QUIET_WINDOW);
  assert.ok(!('reviewWait' in baseline.report));
  assert.ok(!('reviewWait' in advisory.report));
  assert.ok('reviewWait' in quiet.report);
  for (const read of reads) {
    const before = baseline.counts.get(read) ?? 0;
    assert.ok(before > 0, `${read} should be read by the collector already`);
    assert.equal(
      advisory.counts.get(read),
      before,
      `${read} under copilot-advisory`,
    );
    assert.equal(
      quiet.counts.get(read),
      before + 1,
      `${read} under quiet-window`,
    );
  }
});
